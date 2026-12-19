import { removeEmptyArrangementPage } from './services/emptyPageService'
import { recolorBackground } from './services/canvasAnnotationService'
import { imageGroupsForPage } from './services/groupBackgroundService'
import { createHorizontalGroupReflowRequest, applyHorizontalGroupReflow } from './services/horizontalGroupReflowService'
import { resizeGroupPages, type GroupRect } from './services/groupResizeService'
import { refreshArrangementPages } from './services/refreshArrangementService'
import { showBackArtwork } from './services/showBackArtworkService'
import { calculateHorizontalReflow } from './services/horizontalReflowWorkerService'
import { exportFileName } from './services/exportFileName'
import { removeCanvasGroups } from './services/removeCanvasGroups'
import { removeCanvasItems } from './services/removeCanvasItems'
import { updateSelectedRulers } from './services/canvasSelectionService'
import { rulerDimensionLabel } from './services/imageDimensionService'
import type { RulerChange } from './components/ImageDimensionMarkers'
import type { EditImageGroupText } from './components/ImageGroupDetails'
import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react'
import { isTauri } from '@tauri-apps/api/core'
import { invoke, storageMode } from '../../services/backend'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import type { DragDropEvent } from '@tauri-apps/api/webview'
import { listen, type Event } from '@tauri-apps/api/event'
import { Button, Modal, Popconfirm, Tag, message } from 'antd'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { save } from '@tauri-apps/plugin-dialog'
import { constrainHeaderBlock, normalizeLayoutBounds, type Asset, type HeaderBlock, type Item, type LayoutBounds, type Page } from '../../model'
import { loadLayoutBounds, saveLayoutBounds } from './services/layoutBoundsPreferences'
import type { ArtworkBatch } from '../image-edit/types'
import { importAssets, type ImportProgress } from './services/uploadService'
import { importReplacementAsset, replaceAssetArtwork, replaceSelectedAssetId } from './services/assetReplacementService'
import { replaceCanvasItemArtwork, replaceCanvasItemFromPool } from './services/canvasArtworkService'
import UploadPanel, { type UploadPanelTab } from './components/UploadPanel'
import UploadImageList from './components/UploadImageList'
import { ProductGroupingContext, useProductGrouping } from './grouping/useProductGrouping'
import { applyGroupedAttributePatch, repairLegacyProductGroups } from './grouping/productGroupRestore'
import ProductCategoryNav from './components/ProductCategoryNav'
import { matchesProductCategory, UNASSIGNED_PRODUCT_CATEGORY } from './services/productCategoryService'
import './components/upload-workspace.css'
import { paginateAssets, autoArrangePages } from './services/paginationService'



import { exportPage, exportPdf, type PdfExportProgress, type PdfExportQuality } from './services/exportService'
import type { DimensionDisplayOverride } from './services/imageDimensionService'
import { emptyArrangementDisplayState, restoreArrangementDisplay, type ArrangementDisplayState } from './services/arrangementDisplayState'
import { createReviewRecord, exportAndRecord, saveReviewRecord, type ReviewFormat, type ReviewRecordIdentity, type SchematicReviewRecord } from '../schematic-review/reviewRecords'
import { schematicCopy } from './copy'
import ArrangePage from './ArrangePage'
import BatchHistoryPanel from './history/BatchHistoryPanel'
import ReviewAssetPicker from './components/ReviewAssetPicker'
import { currentSharedUser } from './services/sharedTransferService'
import { ArrowLeft, Trash2 } from 'lucide-react'
import type { BatchMetadata } from './types'
import { initializeBatchMetadata } from './services/batchMetadataService'
import { reconcileCloudBatchAssets, reconcileCloudBatchMetadata } from './services/cloudBatchReconciliation'
import Loading from '../../components/Loading'
import { classifyAssetsByProductAndPrint } from './services/classificationService'
import { combineImageGroupsAcrossPages } from './services/groupCombinationService'
import { clearCloudBatchSave, enqueueCloudBatchSave, flushCloudSyncQueue, onCloudBatchSaveComplete, onCloudBatchRecovered, retainCloudAssetPaths } from '../../services/cloudSyncQueue'
import { trackDiagnosticEvent } from '../../services/diagnosticEvents'
import { itemForCanvasDisplay } from './services/canvasDisplayScaleService'

import { type ProductAttributePatch } from './services/productOptionRules'
import { loadProductConfigs, PRODUCT_CONFIGS_UPDATED_EVENT, type ProductConfig } from './services/productConfigService'
import { loadPublicProductConfigs, PUBLIC_PRODUCT_OPTIONS_UPDATED_EVENT } from './services/publicProductOptionService'
import { loadFinishNames } from './services/finishService'
import { setFinishLookup } from './services/assetDetailsService'

import { orderAssetsByProductGroup } from './services/productGroupOrdering'
import { deleteHistoryBatch, discardTemporaryAssets, loadHistoryBatch, type BatchSummary, type BatchLoadProgress } from './services/batchHistoryService'
import { loadAssetSvg } from './services/assetSvgService'
import { loadArtworkGeometry, needsArtworkGeometry } from './services/artworkGeometryService'
type SaveBatchResult = { assets: Asset[]; duplicate: boolean; batchId: string; metadata?: BatchMetadata }
const assetForPersistence = (asset: Asset): Asset => asset.svg && asset.storagePath ? { ...asset, svg: '' } : asset
const mergePersistedAssetMetadata = (current: Asset[], persisted: Asset[]) => {
  const byId = new Map(persisted.map(asset => [asset.id, asset]))
  return current.map((asset, index) => {
    const saved = byId.get(asset.id) ?? persisted[index]
    return saved ? { ...asset, attributes: saved.attributes ?? asset.attributes, storagePath: saved.storagePath || asset.storagePath } : asset
  })
}
type ArrangementUndoSnapshot = {
  pages: Page[]
  displayState: ArrangementDisplayState
  layoutBounds: LayoutBounds
  arrangementSort: 'default' | 'upload'
  defaultArrangementIds: string[]
  activePage: number
  signature: string
}
const clonePages = (pages: Page[]) => typeof structuredClone === 'function' ? structuredClone(pages) : pages.map(page => ({
  ...page,
  items: page.items.map(item => ({ ...item })),
  annotations: page.annotations?.map(annotation => ({ ...annotation })),
  headerBlocks: page.headerBlocks?.map(block => ({ ...block, columns: block.columns.map(column => ({ ...column })) })),
  imageGroups: page.imageGroups?.map(group => ({ ...group,
    itemIds: [...group.itemIds],
    imageCells: group.imageCells?.map(cell => ({ ...cell })),
    details: group.details ? { ...group.details, sizes: group.details.sizes?.map(size => ({ ...size })), fields: group.details.fields?.map(field => ({ ...field })) } : group.details,
    detailGroups: group.detailGroups?.map(panel => ({ ...panel, itemIds: [...panel.itemIds], details: { ...panel.details, sizes: panel.details.sizes?.map(size => ({ ...size })), fields: panel.details.fields?.map(field => ({ ...field })) } })),
  })),
}))
const arrangementSignature = (pages: Page[], displayState: ArrangementDisplayState, layoutBounds: LayoutBounds, arrangementSort: 'default' | 'upload', defaultArrangementIds: string[]) => JSON.stringify({
  pages,
  displayState: {
    dimensionDisplayOverrides: [...displayState.dimensionDisplayOverrides],
    visualScales: [...displayState.visualScales],
    accessoryVisuals: [...displayState.accessoryVisuals],
    zoom: displayState.zoom,
  },
  layoutBounds,
  arrangementSort,
  defaultArrangementIds,
})
export type EditorImport = (request: ArtworkBatch) => Promise<void>
type Props = { editorImportRef?: Ref<EditorImport>; active?: boolean; initialRecord?: SchematicReviewRecord; onRecordSaved?: () => void; onWorkingChange?: (working: boolean) => void; userName?: string; isAdmin?: boolean; onSharedRecordsChanged?: () => void }
export default function SchematicPage({ editorImportRef, active = true, initialRecord, onRecordSaved, onWorkingChange, userName = currentSharedUser(), isAdmin = false, onSharedRecordsChanged }: Props = {}) { const [toast, context] = message.useMessage(); const [assets, setAssets] = useState<Asset[]>(initialRecord?.assets ?? []); const [batchOpen, setBatchOpen] = useState(Boolean(initialRecord)); const [loadingBatchId, setLoadingBatchId] = useState<string | null>(null); const [busy, setBusy] = useState(false); const [dropActive, setDropActive] = useState(false); const [progress, setProgress] = useState<{ parse: ImportProgress; generate: ImportProgress }>({ parse: { phase: 'parse', completed: 0, total: 0 }, generate: { phase: 'generate', completed: 0, total: 0 } }); const [reviewOpen, setReviewOpen] = useState(false); const [confirmingReview, setConfirmingReview] = useState(false); const [externalImportPath, setExternalImportPath] = useState<string | null>(null); const [screen, setScreen] = useState<'upload' | 'arrange'>(initialRecord ? 'arrange' : 'upload'); const [uploadFromArrange, setUploadFromArrange] = useState(false); const [pages, setPages] = useState<Page[]>(initialRecord?.pages ?? []); const [activePage, setActivePage] = useState(initialRecord?.activePage ?? 1); const [selectedItem, setSelectedItem] = useState<string | null>(null); const [selectedGroupIds, setSelectedGroupIds] = useState<string[]>([])
  const assetsRef = useRef<Asset[]>(assets)
  const [arrangementSort, setArrangementSort] = useState<'default' | 'upload'>(initialRecord?.arrangementSort ?? 'default')
  const [defaultArrangementIds, setDefaultArrangementIds] = useState<string[]>(initialRecord?.defaultArrangementIds ?? [])
  const [displayState, setDisplayState] = useState(() => initialRecord ? restoreArrangementDisplay(initialRecord.display) : emptyArrangementDisplayState())
  const [sourceRecordId, setSourceRecordId] = useState(initialRecord?.id)
  const [reflowing, setReflowing] = useState(false)
  const reflowLock = useRef(false)
  const reviewIdentity = useRef<ReviewRecordIdentity | undefined>(initialRecord ? { id: initialRecord.id, sourceRecordId: initialRecord.sourceRecordId, paymentStatus: initialRecord.paymentStatus } : undefined)
  const reviewOutput = useRef(initialRecord?.output ?? '')
  const reviewFormat = useRef<ReviewFormat>(initialRecord?.format ?? 'layout')
  const reviewSaveLock = useRef(false)
  const reviewSaveNotice = useRef<(() => void) | null>(null)
  const closeReviewSaveNotice = () => { const notice = reviewSaveNotice.current; reviewSaveNotice.current = null; notice?.() }
  const exportGeneration = useRef(0)
  const exportLock = useRef(false)
  const resetArrangementDisplay = () => { setDisplayState(emptyArrangementDisplayState()); setSourceRecordId(undefined); reviewIdentity.current = undefined; reviewOutput.current = ''; reviewFormat.current = 'layout'; exportGeneration.current++; closeReviewSaveNotice(); toast.destroy('review-save'); setLayoutBounds(loadLayoutBounds()) }
  const [category, setCategory] = useState(UNASSIGNED_PRODUCT_CATEGORY)
  const [scrollToAssetId, setScrollToAssetId] = useState<string | null>(null)
  const [arrangementPoolFocusId, setArrangementPoolFocusId] = useState<string | null>(null)
  const saveLock = useRef(false)
  const batchLoadLock = useRef(false)
  const replacementLock = useRef(false)
  const uploadLock = useRef(false)
  const [batchLoadProgress, setBatchLoadProgress] = useState<BatchLoadProgress>({ completed: 0, total: 0 })
  const [currentBatchId, setCurrentBatchId] = useState<string | null>(initialRecord?.detachedFromBatch ? null : initialRecord?.sourceBatchId ?? null)
  const [currentBatchOwnerName, setCurrentBatchOwnerName] = useState<string | undefined>(undefined)
  const currentBatchIdRef = useRef<string | null>(currentBatchId)
  const [transferring, setTransferring] = useState(false)
  const [selectedAssetIds, setSelectedAssetIds] = useState<Set<string>>(new Set())
  const [uploadPanelTab, setUploadPanelTab] = useState<UploadPanelTab>('upload')
  const [classifiedAssets, setClassifiedAssets] = useState<Asset[] | null>(null)
  const [reviewSelectedIds, setReviewSelectedIds] = useState<Set<string>>(new Set())
  const [classifying, setClassifying] = useState(false)
  const [batchMetadata, setBatchMetadata] = useState<BatchMetadata>(() => initialRecord?.metadata ?? initializeBatchMetadata(userName))
  const batchMetadataRef = useRef(batchMetadata)
  const [layoutBounds, setLayoutBounds] = useState<LayoutBounds>(() => initialRecord?.layoutBounds ?? loadLayoutBounds())
  const [historyTransition, setHistoryTransition] = useState<'' | 'forward' | 'back'>('')
  const [savingBatch, setSavingBatch] = useState(false)
  const [savingReview, setSavingReview] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [pdfRecordChoice, setPdfRecordChoice] = useState<{ overrides: ReadonlyMap<string, DimensionDisplayOverride>; quality: PdfExportQuality } | null>(null)
  const [exportProgress, setExportProgress] = useState<PdfExportProgress>({ phase: 'rendering', completed: 0, total: 1 })
  const [productConfigs, setProductConfigs] = useState<ProductConfig[]>([])
  const undoStack = useRef<ArrangementUndoSnapshot[]>([])
  const undoCursor = useRef<ArrangementUndoSnapshot | null>(null)
  const skipUndoCapture = useRef(false)
  const previousScreen = useRef(screen)
  const currentArrangementSnapshot = (): ArrangementUndoSnapshot => ({
    pages: clonePages(pages),
    displayState: {
      dimensionDisplayOverrides: new Map(displayState.dimensionDisplayOverrides),
      visualScales: new Map(displayState.visualScales),
      accessoryVisuals: new Map(displayState.accessoryVisuals),
      zoom: displayState.zoom,
    },
    layoutBounds: { ...layoutBounds },
    arrangementSort,
    defaultArrangementIds: [...defaultArrangementIds],
    activePage,
    signature: arrangementSignature(pages, displayState, layoutBounds, arrangementSort, defaultArrangementIds),
  })
  useEffect(() => {
    const snapshot = currentArrangementSnapshot()
    const enteringOrLeavingArrange = previousScreen.current !== screen
    previousScreen.current = screen
    if (screen !== 'arrange' || enteringOrLeavingArrange) {
      undoStack.current = []
      undoCursor.current = snapshot
      skipUndoCapture.current = false
      return
    }
    const previous = undoCursor.current
    if (!previous) {
      undoCursor.current = snapshot
      return
    }
    if (skipUndoCapture.current) {
      skipUndoCapture.current = false
      undoCursor.current = snapshot
      return
    }
    if (previous.signature !== snapshot.signature) {
      undoStack.current.push(previous)
      if (undoStack.current.length > 100) undoStack.current.shift()
    }
    // Page selection alone should not create an undo step, but the latest
    // active page must still be retained if the next edit changes content.
    undoCursor.current = snapshot
  // State setters are intentionally represented by their values here; the
  // snapshot function itself is recreated on each render.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pages, displayState, layoutBounds, arrangementSort, defaultArrangementIds, activePage, screen])
  const undoArrangement = useCallback(() => {
    const previous = undoStack.current.pop()
    if (!previous) return
    skipUndoCapture.current = true
    undoCursor.current = previous
    setPages(clonePages(previous.pages))
    setDisplayState({
      dimensionDisplayOverrides: new Map(previous.displayState.dimensionDisplayOverrides),
      visualScales: new Map(previous.displayState.visualScales),
      accessoryVisuals: new Map(previous.displayState.accessoryVisuals),
      zoom: previous.displayState.zoom,
    })
    setLayoutBounds({ ...previous.layoutBounds })
    setArrangementSort(previous.arrangementSort)
    setDefaultArrangementIds([...previous.defaultArrangementIds])
    setActivePage(previous.activePage)
    setSelectedItem(null)
    setSelectedGroupIds([])
  }, [])
  useEffect(() => {
    const undo = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z' || event.shiftKey || event.repeat || screen !== 'arrange') return
      if (exporting || savingReview || reflowing || busy || savingBatch || transferring || confirmingReview || classifying) return
      const target = event.target
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select, [role="dialog"], .ant-modal, .ant-select'))) return
      if (document.querySelector('.ant-modal-wrap:not([style*="display: none"])')) return
      if (!undoStack.current.length) return
      event.preventDefault()
      undoArrangement()
    }
    window.addEventListener('keydown', undo)
    return () => window.removeEventListener('keydown', undo)
  }, [screen, exporting, savingReview, reflowing, busy, savingBatch, transferring, confirmingReview, classifying, undoArrangement])
  useEffect(() => { assetsRef.current = assets; setSelectedAssetIds(current => new Set([...current].filter(id => assets.some(asset => asset.id === id)))) }, [assets])
  useEffect(() => { currentBatchIdRef.current = currentBatchId }, [currentBatchId])
  useEffect(() => { batchMetadataRef.current = batchMetadata }, [batchMetadata])
  useEffect(() => onCloudBatchRecovered(event => {
    if (event.id !== currentBatchIdRef.current) return
    currentBatchIdRef.current = event.batchId
    setCurrentBatchId(event.batchId)
    if (event.submitted.metadata && event.args.metadata) {
      setBatchMetadata(current => {
        const next = reconcileCloudBatchMetadata(current, event.submitted.metadata as BatchMetadata, event.args.metadata as BatchMetadata)
        batchMetadataRef.current = next
        return next
      })
    }
  }), [])
  useEffect(() => onCloudBatchSaveComplete(event => {
    if (event.id !== currentBatchIdRef.current || !Array.isArray(event.result.assets)) return
    const persisted = event.result.assets as Asset[]
    if (!persisted.length) return
    setAssets(current => { const next = reconcileCloudBatchAssets(current, event.submitted.assets as Asset[], persisted); assetsRef.current = next; return next })
    if (event.result.batchId) {
      currentBatchIdRef.current = event.result.batchId
      setCurrentBatchId(event.result.batchId)
    }
    if (event.submitted.metadata && event.result.metadata && typeof event.result.metadata === 'object') {
      setBatchMetadata(current => reconcileCloudBatchMetadata(current, event.submitted.metadata as BatchMetadata, event.result.metadata as BatchMetadata))
    }
  }), [])
  useEffect(() => {
    let cancelled = false
    const read = () => {
      // Each catalog remains usable when the other source is unavailable.
      void Promise.all([loadProductConfigs().catch(() => []), loadPublicProductConfigs().catch(() => [])]).then(([local, publicProducts]) => {
        if (!cancelled) setProductConfigs([...local, ...publicProducts])
      })
    }
    read()
    window.addEventListener(PRODUCT_CONFIGS_UPDATED_EVENT, read)
    window.addEventListener(PUBLIC_PRODUCT_OPTIONS_UPDATED_EVENT, read)
    return () => { cancelled = true; window.removeEventListener(PRODUCT_CONFIGS_UPDATED_EVENT, read); window.removeEventListener(PUBLIC_PRODUCT_OPTIONS_UPDATED_EVENT, read) }
  }, [])
  useEffect(() => {
    let cancelled = false
    void loadFinishNames().then(lookup => { if (!cancelled) setFinishLookup(lookup) }).catch(() => {})
    return () => { cancelled = true }
  }, [])
  useEffect(() => { if (batchOpen && !sourceRecordId) setAssets(current => repairLegacyProductGroups(current, productConfigs)) }, [batchOpen, productConfigs, sourceRecordId])
  useEffect(() => { onWorkingChange?.(reflowing || busy || exporting || savingBatch || savingReview || transferring || confirmingReview || classifying || Boolean(loadingBatchId)) }, [reflowing, busy, exporting, savingBatch, savingReview, transferring, confirmingReview, classifying, loadingBatchId, onWorkingChange])
  useEffect(() => {
    if (screen !== 'arrange') return
    let cancelled = false
    const placed = new Set(pages.flatMap(page => page.items.map(item => item.assetId)))
    const source = assets.find(asset => placed.has(asset.id) && needsArtworkGeometry(asset))
    if (source) void loadArtworkGeometry(source, currentBatchId ?? undefined).then(geometrySvg => {
      if (!cancelled) setAssets(current => current.map(asset => asset.id === source.id && asset.svg === source.svg && asset.storagePath === source.storagePath ? { ...asset, geometrySvg } : asset))
    }).catch(error => { if (!cancelled) console.warn('标尺图片边界读取失败', error) })
    return () => { cancelled = true }
  }, [screen, assets, currentBatchId, pages])
  const saveBatch = async (confirmedAssets?: Asset[], options: { background?: boolean } = {}) => {
    if (saveLock.current) throw new Error('批次正在保存，请稍候')
    const editBaseAssets = assetsRef.current
    const initialSavingAssets = repairLegacyProductGroups(confirmedAssets ?? editBaseAssets, productConfigs)
    if (!initialSavingAssets.length) return
    if (!isTauri()) { if (confirmedAssets) throw new Error('请在桌面软件中确认并保存'); return }
    const initialBatchId = currentBatchIdRef.current
    const recordId = initialBatchId ?? crypto.randomUUID()
    saveLock.current = true
    setSavingBatch(true)
    try {
      const mode = await storageMode()
      if (currentBatchIdRef.current !== initialBatchId) throw new Error('当前批次已切换，请在打开的批次中重新修改')
      if (mode.shared) {
        // A previous upload may finish during the mode lookup. Retain its
        // permanent paths instead of enqueuing temporary files already cleaned up.
        const nextAssets = reconcileCloudBatchAssets(initialSavingAssets, editBaseAssets, assetsRef.current)
        const next = { id: recordId, savedAt: new Date().toISOString(), assets: nextAssets, metadata: batchMetadataRef.current }
        assetsRef.current = nextAssets
        setAssets(nextAssets)
        currentBatchIdRef.current = recordId; setCurrentBatchId(recordId)
        if (screen === 'arrange') setPages(current => autoArrangePages(current, activePage, assetsForArrangement(current, arrangementSort, nextAssets), layoutBounds, productConfigs, [], displayState.visualScales))
        await enqueueCloudBatchSave({ ...next, assets: nextAssets.map(assetForPersistence) })
        if (!options.background) toast.success({ key: 'batch-save', content: '批次已保存到本机，正在后台同步' })
        return
      }
      await flushCloudSyncQueue(recordId)
      const savingAssets = repairLegacyProductGroups(confirmedAssets ?? assetsRef.current, productConfigs)
      if (!savingAssets.length) return
      const record = { id: recordId, savedAt: new Date().toISOString(), assets: savingAssets, metadata: batchMetadataRef.current }
      const result = await invoke<SaveBatchResult>('save_batch', { ...record, assets: savingAssets.map(assetForPersistence) })
      await clearCloudBatchSave(record.id)
      currentBatchIdRef.current = result.batchId; setCurrentBatchId(result.batchId)
      const persisted = mergePersistedAssetMetadata(savingAssets, result.assets)
      setAssets(persisted)
      if (screen === 'arrange') setPages(current => autoArrangePages(current, activePage, assetsForArrangement(current, arrangementSort, persisted), layoutBounds, productConfigs, [], displayState.visualScales))
      if (category) setSelectedAssetIds(current => new Set([...current].filter(id => persisted.some(asset => asset.id === id && matchesProductCategory(asset, category)))))
      if (category && category !== UNASSIGNED_PRODUCT_CATEGORY && !persisted.some(asset => asset.productId === category)) setCategory('')
      setBatchMetadata(result.metadata ?? batchMetadata)
      toast.success({ key: 'batch-save', content: confirmedAssets ? '图片信息已保存到历史记录' : '批次已保存到历史记录' })
      return result
    } catch (error) { if (confirmedAssets) throw error; toast.error(`保存失败：${String(error)}`) }
    finally { saveLock.current = false; setSavingBatch(false) }
  }
  const grouping = useProductGrouping({ assets, products: productConfigs, save: async next => { await saveBatch(next, { background: true }) },
    activate: (id, memberIds) => { setSelectedAssetIds(new Set(memberIds ?? (id ? [id] : []))); setScrollToAssetId(id); setUploadPanelTab('attributes') }, revealAll: (nextCategory) => setCategory(nextCategory || '') })
  const guideActive = Boolean(grouping.session)
  const confirmAttributes = async (patch: ProductAttributePatch) => {
    if (!selectedAssetIds.size || busy) return
    if (!patch.productId || patch.productId === 'a') throw new Error('请选择产品')
    const next = applyGroupedAttributePatch(assets, selectedAssetIds, patch, productConfigs)
    await saveBatch(next, { background: true })
  }
  const confirmArrangeAttributes = async (assetId: string, patch: ProductAttributePatch) => {
    if (busy || savingBatch) throw new Error('当前批次正在处理，请稍候再保存图片属性')
    if (!patch.productId || patch.productId === 'a') throw new Error('请选择产品')
    const selected = new Set([assetId])
    const before = assets.find(asset => asset.id === assetId)
    if (!before) throw new Error('未找到当前图片')
    const next = repairLegacyProductGroups(applyGroupedAttributePatch(assets, selected, patch, productConfigs), productConfigs)
    const after = next.find(asset => asset.id === assetId)
    await saveBatch(next, { background: true })
    if (!after) return
    const nextPages = autoArrangePages(pages, activePage, assetsForArrangement(pages, arrangementSort, next), layoutBounds, productConfigs, [], displayState.visualScales)
    if (after.backMirrorX !== undefined) {
      for (const page of nextPages) {
        for (const item of page.items) {
          if (item.derivedFrom && (item.arrangementSourceAssetId ?? item.assetId) === assetId) {
            item.mirrorX = after.backMirrorX
          }
        }
      }
    }
    setPages(nextPages)
    setActivePage(current => nextPages.some(page => page.id === current) ? current : nextPages[0]?.id ?? 1)
    setSelectedItem(null)
    setSelectedGroupIds([])
    toast.success('图片属性已保存并重新排列')
  }
  const showProductCategories = batchOpen && assets.length > 0
  const selectAssets = (ids: Set<string>) => {
    if (guideActive) { const id = [...ids].at(-1); if (id) grouping.selectMember(id); return }
    setSelectedAssetIds(ids)
    if (ids.size) {
      setUploadPanelTab('attributes')
      if (ids.size === 1) {
        const asset = assets.find(item => item.id === [...ids][0])
        if (asset?.productGroupId) grouping.resumeGroup(asset.id)
      }
    }
  }
  const visibleAssets = assets.filter(asset => matchesProductCategory(asset, category))
  useEffect(() => {
    if (!scrollToAssetId) return
    const frame = window.requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(`[data-asset-id="${CSS.escape(scrollToAssetId)}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
      setScrollToAssetId(null)
    })
    return () => window.cancelAnimationFrame(frame)
  }, [scrollToAssetId, category, visibleAssets.length])
  const changeCategory = (id: string) => { setCategory(id); setSelectedAssetIds(new Set()) }
  const discardBatch = () => { setScreen('upload'); setSelectedGroupIds([]); grouping.reset(); setUploadPanelTab('upload'); const pendingAssets = assets; setCategory(UNASSIGNED_PRODUCT_CATEGORY); setHistoryTransition('back'); setUploadFromArrange(false); setPages([]); resetArrangementDisplay(); setSelectedItem(null); setAssets([]); setSelectedAssetIds(new Set()); currentBatchIdRef.current = null; setCurrentBatchId(null); setCurrentBatchOwnerName(undefined); setBatchOpen(false); setBatchMetadata(initializeBatchMetadata(userName)); toast.success('已返回批次列表'); if (pendingAssets.length && isTauri()) void discardTemporaryAssets(pendingAssets).catch(e => toast.error(`临时文件清理失败：${String(e)}`)) }
  const deleteAssetsFromBatch = async (targets: Asset[]) => {
    const uniqueTargets = [...new Map(targets.map(asset => [asset.id, asset])).values()]
    if (!uniqueTargets.length || busy || savingBatch || savingReview || exporting || reflowing || saveLock.current || guideActive || transferring) return
    const deletedIds = new Set(uniqueTargets.map(asset => asset.id))
    const batchId = currentBatchIdRef.current
    saveLock.current = true
    setBusy(true)
    let cloudQueued = false
    try {
      // Public review editing changes its snapshot; its source batch can be
      // privately owned by a different user. Persist that edit on review save.
      if (isTauri() && !sourceRecordId) {
        const shared = (await storageMode()).shared
        if (currentBatchIdRef.current !== batchId) throw new Error('当前批次已切换，请在打开的批次中重新删除')
        // Upload completion may replace temporary paths while storage mode is
        // loading. Delete from the latest snapshot, never requeue cleaned files.
        const remainingAssets = assetsRef.current.filter(asset => !deletedIds.has(asset.id))
        if (shared && batchId && remainingAssets.length) {
          await enqueueCloudBatchSave({ id: batchId, savedAt: new Date().toISOString(), assets: remainingAssets.map(assetForPersistence), metadata: batchMetadataRef.current })
          cloudQueued = true
        } else if (shared && batchId) {
          await deleteHistoryBatch(batchId)
        } else if (shared) {
          await discardTemporaryAssets(uniqueTargets)
        } else {
          for (const asset of uniqueTargets) await invoke('delete_asset', { id: asset.id, batchId })
        }
      }
      // Arrangement undo stores placements, not deleted source assets. An old
      // placement must never be resurrected after its source has been removed.
      undoStack.current = []
      skipUndoCapture.current = true
      setAssets(current => current.filter(item => !deletedIds.has(item.id)))
      setPages(current => removeCanvasItems(current, current.flatMap(page => page.items.filter(item => deletedIds.has(item.assetId) || deletedIds.has(item.arrangementSourceAssetId ?? '')).map(item => item.id))))
      setDefaultArrangementIds(current => current.filter(id => !deletedIds.has(id)))
      setSelectedItem(null)
      setSelectedGroupIds([])
      grouping.clearDrafts([...deletedIds])
      setSelectedAssetIds(current => new Set([...current].filter(id => !deletedIds.has(id))))
      setReviewSelectedIds(current => new Set([...current].filter(id => !deletedIds.has(id))))
      setClassifiedAssets(current => current ? current.filter(item => !deletedIds.has(item.id)) : current)
      if (category && !assets.some(item => !deletedIds.has(item.id) && matchesProductCategory(item, category))) setCategory('')
      toast.success(`${uniqueTargets.length === 1 ? '图片已删除' : `已删除 ${uniqueTargets.length} 张图片`}${sourceRecordId ? '，保存当前示意图后生效' : cloudQueued ? '，云端同步中' : ''}`)
    } catch (error) { toast.error(`删除图片失败：${String(error)}`) }
    finally { saveLock.current = false; setBusy(false) }
  }
  const deleteAssetFromBatch = async (asset: Asset) => { await deleteAssetsFromBatch([asset]) }
  const deleteSelectedAssets = async () => { await deleteAssetsFromBatch(assets.filter(asset => selectedAssetIds.has(asset.id))) }
  const replaceImage = async (asset: Asset) => {
    if (replacementLock.current || busy || savingBatch || saveLock.current || guideActive || confirmingReview || classifying) return
    replacementLock.current = true
    setBusy(true)
    setDropActive(false)
    const previousTab = uploadPanelTab
    setUploadPanelTab('upload')
    setProgress({ parse: { phase: 'parse', completed: 0, total: 0 }, generate: { phase: 'generate', completed: 0, total: 0 } })
    let imported: Asset | null = null
    let replaced = false
    try {
      imported = await importReplacementAsset(next => setProgress(current => ({ ...current, [next.phase]: next })))
      if (!imported) return
      const nextAssets = replaceAssetArtwork(assets, asset.id, imported)
      const newId = imported.id
      setAssets(nextAssets)
      setSelectedAssetIds(current => replaceSelectedAssetId(current, asset.id, newId))
      setReviewSelectedIds(current => replaceSelectedAssetId(current, asset.id, newId))
      setDefaultArrangementIds(current => current.map(id => id === asset.id ? newId : id))
      setClassifiedAssets(null)
      setPages([])
      setSelectedItem(null)
      setSelectedGroupIds([])
      grouping.clearDrafts([asset.id])
      replaced = true
      await discardTemporaryAssets([asset]).catch(() => {})
      toast.success('图片已更换，尺寸和源图片信息已更新；保存批次后写入历史记录')
    } catch (error) {
      if (imported && !replaced) await discardTemporaryAssets([imported]).catch(() => {})
      toast.error(`更换图片失败：${String(error)}`)
    } finally {
      replacementLock.current = false
      setBusy(false)
      setUploadPanelTab(previousTab)
    }
  }
  const replaceCanvasImage = async (itemId: string) => {
    if (replacementLock.current || busy || savingBatch || exporting || saveLock.current) return
    replacementLock.current = true
    setBusy(true)
    let imported: Asset | null = null
    let replaced = false
    try {
      const item = pages.flatMap(page => page.items).find(value => value.id === itemId)
      const original = assets.find(asset => asset.id === item?.assetId)
      if (!original) throw new Error('需要更换的图片已不在当前示意图中')
      imported = await importReplacementAsset()
      if (!imported) return
      const next = replaceCanvasItemArtwork(assets, pages, itemId, imported, displayState.dimensionDisplayOverrides)
      const newId = imported.id
      setAssets(next.assets)
      setPages(next.pages)
      setSelectedAssetIds(current => replaceSelectedAssetId(current, original.id, newId))
      setReviewSelectedIds(current => replaceSelectedAssetId(current, original.id, newId))
      setDefaultArrangementIds(current => current.map(id => id === original.id ? newId : id))
      setClassifiedAssets(null)
      grouping.clearDrafts([original.id])
      setSelectedItem(itemId)
      setSelectedGroupIds([])
      replaced = true
      await discardTemporaryAssets([original]).catch(() => {})
      toast.success('图片已更换，图片列表已同步，排列位置已保留')
    } catch (error) {
      if (imported && !replaced) await discardTemporaryAssets([imported]).catch(() => {})
      toast.error(`更换图片失败：${String(error)}`)
    } finally {
      replacementLock.current = false
      setBusy(false)
    }
  }
  const openBatch = async (record: BatchSummary) => {
    if (batchLoadLock.current || busy || savingBatch) return
    const startedAt = performance.now()
    trackDiagnosticEvent({ event: 'history_open', command: 'load_batch', batchId: record.id, assetCount: record.assetCount })
    batchLoadLock.current = true
    setBatchLoadProgress({ completed: 0, total: record.assetCount })
    grouping.reset(); setLoadingBatchId(record.id); setHistoryTransition('forward');
    try {
      const loaded = await loadHistoryBatch(record.id, setBatchLoadProgress)
      const missingSources = loaded.assets.filter(asset => !asset.svg && !asset.storagePath).length
      if (missingSources) trackDiagnosticEvent({ event: 'source_missing', stage: 'source', location: 'other', sourceCount: loaded.assets.length, missingCount: missingSources })
      trackDiagnosticEvent({ event: 'history_opened', command: 'load_batch', batchId: record.id, assetCount: loaded.assets.length, elapsedMs: Math.round(performance.now() - startedAt) })
      setUploadPanelTab('upload'); setCategory(UNASSIGNED_PRODUCT_CATEGORY); setUploadFromArrange(false); setPages([]); resetArrangementDisplay(); setSelectedItem(null); setAssets(repairLegacyProductGroups(loaded.assets, productConfigs)); setSelectedAssetIds(new Set()); currentBatchIdRef.current = loaded.id; setCurrentBatchId(loaded.id); setCurrentBatchOwnerName(loaded.ownerName ?? record.ownerName); setBatchMetadata(initializeBatchMetadata(userName, { metadata: loaded.metadata, savedAt: loaded.savedAt })); setBatchOpen(true); toast.success('已打开历史批次')
    } catch (error) {
      trackDiagnosticEvent({ event: 'history_error', command: 'load_batch', batchId: record.id, elapsedMs: Math.round(performance.now() - startedAt) })
      toast.error(`历史批次加载失败：${String(error)}`)
    }
    finally { batchLoadLock.current = false; setLoadingBatchId(null) }
  }
  const upload = useCallback(async (source?: string | ArtworkBatch, forceNewBatch = false) => {
    if (uploadLock.current || replacementLock.current || transferring || busy || savingBatch) return
    uploadLock.current = true
    const wasOpen = !forceNewBatch && batchOpen
    const importBatchId = wasOpen && currentBatchId ? currentBatchId : crypto.randomUUID()
    if (forceNewBatch) {
      grouping.reset(); setPages([]); resetArrangementDisplay(); setSelectedItem(null); setSelectedGroupIds([])
      setAssets([]); setSelectedAssetIds(new Set()); setBatchOpen(false); setBatchMetadata(initializeBatchMetadata(userName))
      if (assets.length && isTauri()) void discardTemporaryAssets(assets).catch(() => {})
    }
    currentBatchIdRef.current = importBatchId; setCurrentBatchId(importBatchId); setBusy(true); setDropActive(false)
    setProgress({ parse: { phase: 'parse', completed: 0, total: 0 }, generate: { phase: 'generate', completed: 0, total: 0 } })
    const streamedIds = new Set<string>()
    const editorRequest = typeof source === 'object' ? source : undefined
    const importedSourceRevisions: number[] = []
    const importSource = editorRequest ? {
      ...editorRequest,
      onResult(id: number, error?: string) {
        if (!error) importedSourceRevisions.push(id)
        editorRequest.onResult(id, error)
      },
    } : source
    let metadata = wasOpen ? batchMetadata : initializeBatchMetadata(userName)
    let initializedName = false
    const initializeBatchName = (imported: Asset[]) => {
      if (wasOpen || initializedName || !imported.length) return
      const fileName = (imported[0].sourceFileName || imported[0].name).split(/[\\/]/).pop() || ''
      metadata = { ...metadata, customerName: fileName.replace(/\.svg$/i, '') }
      initializedName = true; setBatchMetadata(metadata)
    }
    try {
      const imported = await importAssets(next => {
        setProgress(current => ({ ...current, [next.phase]: next }))
        if (typeof source === 'object') {
          void toast.loading({ key: 'editor-import', content: `正在处理原图 ${next.completed} / ${next.total}`, duration: 0 })
        }
      }, batch => {
        initializeBatchName(batch); batch.forEach(asset => streamedIds.add(asset.id))
        if (screen === 'arrange' && batch.length) setArrangementPoolFocusId(batch.at(-1)!.id)
        setAssets(current => { const existing = new Set(current.map(asset => asset.id)); return [...current, ...batch.filter(asset => !existing.has(asset.id))] })
        setBatchOpen(true)
      }, importSource)
      if (typeof source === 'object') {
        if (!imported.length) throw new Error('图稿导入失败，请返回订单图片编辑查看原因并重试')
        const failed = source.items.length - imported.length
        if (failed) void toast.warning(`已导入 ${imported.length} 张，${failed} 张失败，请返回订单图片编辑重试`, 6)
        if (screen === 'upload') {
          setCategory(UNASSIGNED_PRODUCT_CATEGORY)
          setSelectedAssetIds(new Set())
          setScrollToAssetId(imported[0].id)
        }
      }
      initializeBatchName(imported)
      if (imported.length && streamedIds.size === 0) { if (screen === 'arrange') setArrangementPoolFocusId(imported.at(-1)!.id); setAssets(current => [...current, ...imported]); setBatchOpen(true) }
      if (!imported.length) return
      editorRequest?.onCommitted?.(importedSourceRevisions)
      try {
        if ((await storageMode()).shared) {
          const all = [...(wasOpen ? assets : []), ...imported]
          try {
            await enqueueCloudBatchSave({ id: importBatchId, savedAt: new Date().toISOString(), assets: all.map(assetForPersistence), metadata })
            toast.success('图片已解析，正在后台保存到共享文件存储')
          } catch (error) { toast.error(`图片已解析，但共享保存任务未加入队列：${String(error)}`) }
        } else toast.success(wasOpen ? schematicCopy.adding : schematicCopy.creating)
      } catch (error) { toast.error(`图片已解析，但存储配置读取失败，图片已保留：${String(error)}`) }
    } catch (error) {
      if (streamedIds.size) {
        setAssets(current => current.filter(asset => !streamedIds.has(asset.id)))
        setSelectedAssetIds(current => new Set([...current].filter(id => !streamedIds.has(id))))
        if (!wasOpen) { setBatchOpen(false); currentBatchIdRef.current = null; setCurrentBatchId(null); setBatchMetadata(initializeBatchMetadata(userName)) }
      }
      toast.error(String(error))
    } finally {
      if (typeof source === 'object') toast.destroy('editor-import')
      uploadLock.current = false
      setBusy(false)
    }
  }, [assets, batchMetadata, batchOpen, currentBatchId, transferring, busy, savingBatch, screen, toast, userName])
  // The retained page owns the live batch, including unsaved changes and the arrangement pool.
  useImperativeHandle(editorImportRef, () => (request: ArtworkBatch) => {
    if (guideActive || reviewOpen || externalImportPath || pdfRecordChoice) {
      throw new Error('请先在生成示意图中完成当前操作，再导入图稿')
    }
    if (uploadLock.current || replacementLock.current || batchLoadLock.current || saveLock.current ||
      busy || savingBatch || savingReview || exporting || reflowing || loadingBatchId ||
      transferring || confirmingReview || classifying || grouping.saving) {
      throw new Error('示意图正在处理，请稍后再导入')
    }
    return upload(request)
  })
  // Tauri drops are window-wide: hidden, retained modules must not consume them.
  useEffect(() => {
    if (!active) { setDropActive(false); return }
    if (!isTauri()) return
    let cancelled = false
    let unlisten = () => {}
    const onDrop = (event: Event<DragDropEvent>) => {
      if (cancelled || busy || savingBatch || transferring || guideActive) return
      if (event.payload.type === 'enter' || event.payload.type === 'over') setDropActive(true)
      else if (event.payload.type === 'leave') setDropActive(false)
      else if (event.payload.type === 'drop') {
        setDropActive(false)
        const path = event.payload.paths.find(item => /\.svg$/i.test(item))
        if (path) void upload(path)
        else toast.error('仅支持 SVG 文件')
      }
    }
    void Promise.resolve().then(() => getCurrentWebview()).then(webview => webview.onDragDropEvent(onDrop))
      .then(stop => { if (cancelled) stop(); else unlisten = stop }).catch(() => {})
    return () => { cancelled = true; unlisten() }
  }, [active, busy, savingBatch, transferring, guideActive, upload, toast])
  useEffect(() => { if (!isTauri()) return; let cancelled = false; let unlisten = () => {}; void listen<{ path: string }>('external-svg-import', event => { if (cancelled) return; if (screen === 'upload') void upload(event.payload.path); else { setExternalImportPath(event.payload.path); void getCurrentWindow().setFocus().catch(() => {}) } }).then(stop => { if (cancelled) stop(); else unlisten = stop }).catch(() => {}); return () => { cancelled = true; unlisten() } }, [screen, upload])
  const externalImportDialog = <Modal open={Boolean(externalImportPath)} title="接受到新图片是否处理新批次" footer={<><Button onClick={() => setExternalImportPath(null)}>取消</Button><Button onClick={() => { const path = externalImportPath; if (!path) return; setExternalImportPath(null); setUploadFromArrange(true); setScreen('upload'); void upload(path) }}>追加当前批次</Button><Button type="primary" onClick={() => { const path = externalImportPath; if (!path) return; setExternalImportPath(null); setUploadFromArrange(true); setScreen('upload'); void upload(path, true) }}>新建批次</Button></>}><p>当前正在示意图排列页，请选择如何处理这张 SVG。</p></Modal>
  const openReview = async () => { if (!assets.length || busy || confirmingReview || classifying) return; setClassifying(true); await new Promise<void>(resolve => window.setTimeout(resolve, 120)); const classified = classifyAssetsByProductAndPrint(assets); setClassifiedAssets(classified); setReviewSelectedIds(new Set(classified.map(asset => asset.id))); setClassifying(false); setReviewOpen(true) }
  const confirmReview = async () => {
    if (confirmingReview) return
    const ordered = classifiedAssets ?? assetsRef.current
    const chosen = ordered.filter(asset => reviewSelectedIds.has(asset.id))
    if (!chosen.length) return
    if (!isTauri()) return
    setConfirmingReview(true)
    const localArtworkPaths = new Map(assetsRef.current.flatMap(asset => asset.storagePath ? [[asset.id, asset.storagePath] as const] : []))
    const releaseArtwork = retainCloudAssetPaths(localArtworkPaths.values())
    try {
      const initialBatchId = currentBatchIdRef.current
      const recordId = initialBatchId ?? crypto.randomUUID()
      const { shared } = await storageMode()
      if (currentBatchIdRef.current !== initialBatchId) throw new Error('当前批次已切换，请在打开的批次中重新生成')
      let batchId = recordId
      let persisted: Asset[]
      let savedMetadata = batchMetadataRef.current
      let duplicate = false
      if (shared) {
        currentBatchIdRef.current = recordId; setCurrentBatchId(recordId)
        const latestAssets = assetsRef.current
        await enqueueCloudBatchSave({ id: recordId, savedAt: new Date().toISOString(), assets: latestAssets.map(assetForPersistence), metadata: batchMetadataRef.current })
        persisted = assetsRef.current
      } else {
        await flushCloudSyncQueue(recordId)
        const latestAssets = assetsRef.current
        const record = { id: recordId, savedAt: new Date().toISOString(), assets: latestAssets, metadata: batchMetadataRef.current }
        const result = await invoke<SaveBatchResult>('save_batch', { ...record, assets: latestAssets.map(assetForPersistence) })
        await clearCloudBatchSave(record.id)
        persisted = mergePersistedAssetMetadata(latestAssets, result.assets)
        batchId = result.batchId
        savedMetadata = result.metadata ?? savedMetadata
        duplicate = result.duplicate
      }
      const persistedById = new Map(persisted.map(asset => [asset.id, asset]))
      // Packing uses physical size and source-image metadata. Keep originals
      // on disk; the canvas requests PNGs and editing reads only its target.
      const chosenPersisted = chosen.map(asset => (shared ? assetsRef.current.find(current => current.id === asset.id) : undefined) ?? persistedById.get(asset.id) ?? asset)
      const configs = productConfigs.length ? productConfigs : (await Promise.all([
        loadProductConfigs().catch(() => []), loadPublicProductConfigs().catch(() => []),
      ])).flat()
      const chosenById = new Map(chosenPersisted.map(asset => [asset.id, asset]))
      const arrangementAssets = (shared ? assetsRef.current : persisted).map(asset => {
        const hydrated = chosenById.get(asset.id)
        return hydrated ? { ...asset, svg: hydrated.svg } : asset
      })
      const arrangementById = new Map(arrangementAssets.map(asset => [asset.id, asset]))
      const chosenArrangement = chosenPersisted.map(asset => arrangementById.get(asset.id) ?? asset)
      setProductConfigs(configs); currentBatchIdRef.current = batchId; setCurrentBatchId(batchId); assetsRef.current = arrangementAssets; setAssets(arrangementAssets); setDefaultArrangementIds(chosenArrangement.map(asset => asset.id)); setArrangementSort('default'); setClassifiedAssets(null); setReviewSelectedIds(new Set()); setBatchMetadata(shared ? batchMetadataRef.current : savedMetadata)
      const nextPages = paginateAssets(chosenArrangement, 1000, layoutBounds, configs)
      setPages(nextPages); setDisplayState(emptyArrangementDisplayState()); setSelectedItem(null); setSelectedGroupIds([]); setActivePage(1); setReviewOpen(false); setScreen('arrange')
      toast.success(shared ? `已生成 ${chosenArrangement.length} 张图片的示意图，批次已保存到本机并后台同步` : duplicate ? `已确认 ${chosenArrangement.length} 张图片进入生产（历史批次已存在，未重复保存）` : `已确认 ${chosenArrangement.length} 张图片进入生产`)
    } catch (e) { toast.error(`保存图片失败：${String(e)}`) }
    finally { releaseArtwork(); setConfirmingReview(false) }
  }
  const updatePageItem = useCallback((next: Item) => setPages(current => current.map(page => {
    if (page.id !== activePage) return page
    const previous = page.items.find(item => item.id === next.id)
    if (!previous) return page
    const updated = { ...previous, ...next }
    const items = page.items.map(item => item.id === next.id ? updated : item)
    const rulerChanged = (['rulerUnit', 'rulerWidth', 'rulerHeight', 'sizeAxis'] as const).some(key => previous[key] !== updated[key])
    // Moving, scaling or switching artwork must preserve manually edited Size.
    if (!rulerChanged || updated.suppressRuler || updated.derivedFrom) return { ...page, items }
    const asset = assets.find(asset => asset.id === updated.assetId)
    const override = displayState.dimensionDisplayOverrides.get(updated.id)
    const size = asset ? rulerDimensionLabel(asset, updated, override?.precision, override?.decimalPlaces) : undefined
    if (!size) return { ...page, items }
    const updateDetails = (details: NonNullable<Page['imageGroups']>[number]['details'], itemIds: string[]) => {
      if (!details || !itemIds.includes(updated.id)) return details
      const primary = itemIds.find(id => items.some(item => item.id === id && !item.derivedFrom))
      return { ...details, size: primary === updated.id ? size : details.size,
        sizes: details.sizes?.map(value => value.itemId === updated.id ? { ...value, label: size } : value) }
    }
    return { ...page, items, imageGroups: page.imageGroups?.map(group => ({ ...group,
      details: updateDetails(group.details, group.itemIds),
      detailGroups: group.detailGroups?.map(panel => ({ ...panel, details: updateDetails(panel.details, panel.itemIds)! })),
    })) }
  })), [activePage, assets, displayState.dimensionDisplayOverrides])
  const changeRuler: RulerChange = useCallback((itemId, patch) => setPages(current => current.map(page => page.id === activePage ? { ...page, items: page.items.map(item => item.id === itemId ? { ...item, ...patch } : item) } : page)), [activePage])
  const editCanvasText: EditImageGroupText = useCallback((itemIds, target, value) => setPages(current => current.map(page => page.id === activePage ? {
    ...page,
    imageGroups: page.imageGroups?.map(group => {
      const updateDetails = (details: NonNullable<typeof group.details>, ids: string[]) => {
        if (!ids.some(id => itemIds.includes(id))) return details
        if (target === 'size') return { ...details, size: value, sizes: details.sizes?.map(entry => itemIds.includes(entry.itemId) ? { ...entry, label: value } : entry) }
        if (target.startsWith('field:')) {
          const key = target.slice('field:'.length)
          return { ...details, fields: details.fields?.map(field => field.key === key ? { ...field, text: value } : field) }
        }
        if (target === 'heading' || target === 'qt' || target === 'finish' || target === 'note' || target === 'accessoryCode') return { ...details, [target]: value }
        return details
      }
      const details = group.details ? updateDetails(group.details, group.itemIds) : group.details
      const detailGroups = group.detailGroups?.map(panel => ({ ...panel, details: updateDetails(panel.details, panel.itemIds) }))
      return details === group.details && detailGroups === group.detailGroups ? group : { ...group, details, detailGroups }
    }),
  } : page)), [activePage])
  const changeLayoutBounds = (value: LayoutBounds) => {
    const next = normalizeLayoutBounds(value)
    try {
      const nextPages = autoArrangePages(pages, activePage, assetsForArrangement(pages, arrangementSort), next, productConfigs, [], displayState.visualScales)
      setLayoutBounds(next)
      setPages(nextPages)
      if (!nextPages.some(page => page.id === activePage)) setActivePage(nextPages.at(-1)?.id ?? 1)
      setSelectedItem(null)
      setSelectedGroupIds([])
      try { saveLayoutBounds(next) }
      catch (error) { toast.warning(`排列区域已应用，但未能保存到本机：${String(error)}`) }
    } catch (error) { toast.error(String(error)) }
  }
  const addHeaderBlock = () => {} 
  const changeHeaderBlock = (block: HeaderBlock) => setPages(current => current.map(page => page.id === activePage ? {
    ...page, headerBlocks: page.headerBlocks?.map(item => item.id === block.id ? constrainHeaderBlock({ ...block, auto: false }, layoutBounds) : item),
  } : page))
  const removeHeaderBlock = (id: string) => {
    setPages(current => current.map(page => page.id === activePage ? { ...page, headerBlocks: page.headerBlocks?.filter(block => block.id !== id) } : page))
    setSelectedItem(current => current === id ? null : current)
  }
  const usedIds = new Set(pages.flatMap(page => page.items.flatMap(item => [item.assetId, item.arrangementSourceAssetId ?? item.assetId])))
  const allAssetsSelected = visibleAssets.length > 0 && visibleAssets.every(asset => selectedAssetIds.has(asset.id))
  const itemAtDropPoint = (page: Page, x: number, y: number) => {
    const pointInItem = (item: Item) => {
      const display = itemForCanvasDisplay(item, displayState.visualScales.get(item.id) ?? 1)
      const angle = -(display.rotation ?? 0) * Math.PI / 180
      const dx = x - display.x, dy = y - display.y
      const localX = dx * Math.cos(angle) - dy * Math.sin(angle)
      const localY = dx * Math.sin(angle) + dy * Math.cos(angle)
      return Math.abs(localX) <= display.w / 2 && Math.abs(localY) <= display.h / 2
    }
    const direct = [...page.items].reverse().find(pointInItem)
    if (direct) return direct
    for (const group of [...imageGroupsForPage(page)].reverse()) {
      const cell = group.imageCells?.find(value => group.itemIds.includes(value.itemId)
        && x >= value.x && x <= value.x + value.width && y >= value.y && y <= value.y + value.height)
      const cellItem = cell && page.items.find(item => item.id === cell.itemId)
      if (cellItem) return cellItem
      if (x >= group.x && x <= group.x + group.width && y >= group.y && y <= group.y + (group.backgroundHeight ?? group.height)) {
        const groupItems = group.itemIds.map(id => page.items.find(item => item.id === id)).filter(Boolean) as Item[]
        const groupItem = groupItems.find(item => !item.derivedFrom) ?? groupItems.at(-1)
        if (groupItem) return groupItem
      }
    }
    return undefined
  }
  const addAssetToPage = async (assetId: string, x?: number, y?: number) => {
    if (usedIds.has(assetId) || busy || replacementLock.current || exporting || savingBatch || reflowing) return
    let asset = assetsRef.current.find(item => item.id === assetId)
    if (!asset) return
    replacementLock.current = true
    setBusy(true)
    const batchId = currentBatchIdRef.current
    const releaseArtwork = retainCloudAssetPaths(asset.storagePath ? [asset.storagePath] : [])
    try {
      // Unselected large-upload images stay on disk. Read only the image
      // entering the canvas, before adding a placement or replacing artwork.
      if (!asset.svg) {
        const svg = await loadAssetSvg(asset, batchId ?? undefined)
        if (currentBatchIdRef.current !== batchId) throw new Error('当前批次已切换，请重新添加图片')
        const latest = assetsRef.current.find(value => value.id === assetId)
        if (!latest) throw new Error('该图片已不在当前批次中')
        asset = { ...latest, svg }
        const hydrated = asset
        assetsRef.current = assetsRef.current.map(value => value.id === assetId ? hydrated : value)
        setAssets(assetsRef.current)
      }
      const currentPage = pages.find(page => page.id === activePage)
      const target = currentPage && x !== undefined && y !== undefined ? itemAtDropPoint(currentPage, x, y) : undefined
      if (target) {
        const replacement = asset
        const next = replaceCanvasItemFromPool(assetsRef.current, pages, target.id, replacement, displayState.dimensionDisplayOverrides)
        assetsRef.current = next.assets
        setAssets(next.assets)
        setPages(next.pages)
        setDefaultArrangementIds(current => current.map(id => id === target.assetId ? replacement.id : id))
        setSelectedAssetIds(current => replaceSelectedAssetId(current, target.assetId, replacement.id))
        setReviewSelectedIds(current => replaceSelectedAssetId(current, target.assetId, replacement.id))
        setClassifiedAssets(null)
        grouping.clearDrafts([target.assetId, replacement.id])
        setSelectedItem(target.id)
        setSelectedGroupIds([])
        toast.success('图片已替换，原图片已回到图片池')
        return
      }
      const nextPages = autoArrangePages(pages, activePage, assetsForArrangement(pages, arrangementSort, assetsRef.current), layoutBounds, productConfigs, [assetId], displayState.visualScales)
      setPages(nextPages)
      setActivePage(nextPages.find(page => page.items.some(item => item.assetId === assetId))?.id ?? 1)
    } catch (error) { toast.error(String(error)) }
    finally { releaseArtwork(); replacementLock.current = false; setBusy(false) }
  }
  const deleteCanvasGroups = (ids: string[]) => {
    setPages(current => removeCanvasGroups(current, ids))
    setSelectedItem(null)
    setSelectedGroupIds([])
  }
  const deleteCanvasItems = (ids: string[]) => {
    setPages(current => removeCanvasItems(current, ids))
    setSelectedItem(null)
    setSelectedGroupIds([])
  }
  const reorderPages = (source: number, target: number) => setPages(current => {
    const from = current.findIndex(page => page.id === source), to = current.findIndex(page => page.id === target)
    if (from < 0 || to < 0 || from === to) return current
    const next = [...current]; const [moved] = next.splice(from, 1); next.splice(to, 0, moved); return next
  })
  const showArtworkBack = (itemId: string, originalSvg?: string, version?: string) => {
    if (reflowLock.current || exportLock.current || busy) return
    const page = pages.find(page => page.id === activePage)
    const item = page?.items.find(item => item.id === itemId)
    const asset = item && assets.find(asset => asset.id === item.assetId)
    if (!page || !asset) return
    try {
      const result = showBackArtwork(page, itemId, originalSvg ? { ...asset, svg: originalSvg } : asset, displayState, layoutBounds, version)
      if (!result) return
      const changed = pages.map(page => page.id === activePage ? result.page : page)
      const next = result.requiresReflow ? refreshArrangementPages(changed, activePage, layoutBounds) : changed
      setPages(next); setDisplayState(result.display)
      setActivePage(next.find(page => page.items.some(item => item.id === result.itemId))?.id ?? activePage)
      setSelectedItem(result.itemId); setSelectedGroupIds([])
    } catch (error) { toast.error(String(error)) }
  }
  const horizontalGroup = async (itemId: string) => {
    if (reflowLock.current || exportLock.current || busy) return
    const currentPage = pages.find(page => page.id === activePage)
    const group = currentPage && imageGroupsForPage(currentPage).find(group => group.itemIds.includes(itemId))
    if (!group) return
    reflowLock.current = true; setReflowing(true)
    try {
      const request = createHorizontalGroupReflowRequest(pages, activePage, group.id, layoutBounds, displayState.visualScales)
      const plan = await calculateHorizontalReflow(request)
      const next = applyHorizontalGroupReflow(pages, plan)
      setPages(current => current === pages ? next : current)
      setActivePage(plan.horizontal.pageId); setSelectedItem(itemId); setSelectedGroupIds([])
    } catch (error) { toast.error(`横排失败：${String(error)}`) }
    finally { reflowLock.current = false; setReflowing(false) }
  }
  const resizeGroup = async (groupId: string, rect: GroupRect) => {
    if (reflowLock.current || exportLock.current || busy) return
    reflowLock.current = true; setReflowing(true)
    try {
      await new Promise<void>(resolve => window.setTimeout(resolve, 0))
      const next = resizeGroupPages(pages, activePage, groupId, rect, layoutBounds, displayState.visualScales)
      setPages(current => current === pages ? next : current)
      const destination = next.find(page => page.imageGroups?.some(group => group.id === groupId))
      if (destination) { setActivePage(destination.id); setSelectedItem(null); setSelectedGroupIds([groupId]) }
    } catch (error) { toast.error(`调整块大小失败：${String(error)}`) }
    finally { reflowLock.current = false; setReflowing(false) }
  }
  const deleteEmptyPage = (id: number) => {
    if (busy || exporting || savingReview || reflowLock.current) return
    const next = removeEmptyArrangementPage(pages, id)
    if (next === pages) return
    const removedIndex = pages.findIndex(page => page.id === id)
    setPages(next)
    if (activePage === id) setActivePage(next[Math.min(removedIndex, next.length - 1)].id)
    setSelectedItem(null)
    setSelectedGroupIds([])
  }
  const addPage = () => { const id = Math.max(0, ...pages.map(page => page.id)) + 1; setPages(current => [...current, { id, name: `页面 ${id}`, items: [] }]); setActivePage(id) }
  const selectGroup = (id: string, ctrlKey: boolean) => {
    setSelectedItem(null)
    if (!ctrlKey) { setSelectedGroupIds([id]); return }
    setSelectedGroupIds(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id])
  }
  const combineSelectedGroups = () => {
    if (selectedGroupIds.length < 2 || reflowLock.current || exportLock.current || busy) return
    try {
      const selections = selectedGroupIds.map(groupId => pages.flatMap(page => (page.imageGroups ?? []).map(group => ({ pageId: page.id, groupId: group.id }))).find(selection => selection.groupId === groupId)).filter(Boolean) as { pageId: number; groupId: string }[]
      const next = combineImageGroupsAcrossPages(pages, selections, assets)
      const combined = next.flatMap(page => page.imageGroups ?? []).find(group => !pages.some(page => page.imageGroups?.some(previous => previous.id === group.id)))
      const start = Math.min(...selections.map(selection => next.findIndex(page => page.id === selection.pageId)))
      const nextPages = autoArrangePages(next, start, assetsForArrangement(next, arrangementSort), layoutBounds, productConfigs, [], displayState.visualScales)
      setPages(nextPages)
      const destination = combined && nextPages.find(page => page.imageGroups?.some(group => group.id === combined.id))
      if (destination) setActivePage(destination.id)
      setSelectedGroupIds(destination && combined ? [combined.id] : [])
      setSelectedItem(null)
      toast.success(`已组合 ${selections.length} 组图片，可继续选择其他组进行组合`)
    } catch (error) { toast.error(String(error)) }
  }
  const assetsForArrangement = (sourcePages: Page[], mode: 'default' | 'upload', sourceAssets: Asset[] = assets) => {
    if (mode === 'upload') return sourceAssets
    const order = new Map<string, number>(defaultArrangementIds.map((id, index) => [id, index]))
    let index = 0
    for (const page of sourcePages) for (const item of page.items) {
      const sourceId = item.arrangementSourceAssetId ?? item.assetId
      if (!item.derivedFrom && !order.has(sourceId)) order.set(sourceId, defaultArrangementIds.length + index++)
    }
    if (!defaultArrangementIds.length) return classifyAssetsByProductAndPrint(sourceAssets)
    return [...sourceAssets].sort((a, b) => (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.id) ?? Number.MAX_SAFE_INTEGER))
  }
  const refreshArrangement = () => {
    if (reflowLock.current || exportLock.current || busy) return
    try {
      const nextPages = refreshArrangementPages(pages, activePage, layoutBounds)
      setPages(nextPages)
      if (!nextPages.some(page => page.id === activePage)) setActivePage(nextPages.at(-1)?.id ?? 1)
      setSelectedItem(null)
      setSelectedGroupIds([])
      toast.success('已刷新排列，保留块内调整并向前补位')
    }
    catch (error) { toast.error(`刷新排列失败：${String(error)}`) }
  }
  const saveArrangementReview = async () => {
    if (reviewSaveLock.current || exportLock.current || reflowLock.current || !pages.length || !assets.length) return
    if (!isTauri()) { toast.error('请在桌面软件中保存示意图审核记录'); return }
    reviewSaveLock.current = true
    setSavingReview(true)
    try {
      const output = reviewOutput.current || `示意图布局-${batchMetadataRef.current.customerName?.trim() || '未命名'}`
      const record = createReviewRecord({ assets, pages, activePage, metadata: batchMetadataRef.current, layoutBounds, arrangementSort, defaultArrangementIds, sourceBatchId: currentBatchIdRef.current ?? undefined }, displayState, reviewOutput.current ? reviewFormat.current : 'layout', output, reviewIdentity.current)
      reviewIdentity.current = { id: record.id, sourceRecordId: record.sourceRecordId, paymentStatus: record.paymentStatus }
      reviewOutput.current = record.output
      reviewFormat.current = record.format
      await saveReviewRecord(record)
      exportGeneration.current++
      closeReviewSaveNotice()
      onRecordSaved?.()
      toast.success('示意图排列已保存到示意图审核')
    } catch (error) { toast.error(`示意图保存失败：${String(error)}`) }
    finally { reviewSaveLock.current = false; setSavingReview(false) }
  }
  const exportCurrent = async (format: 'jpg' | 'png' | 'svg' | 'pdf', displayOverrides: ReadonlyMap<string, DimensionDisplayOverride>, quality: PdfExportQuality = 'standard', recordMode?: 'new' | 'overwrite') => {
    if (exportLock.current || reviewSaveLock.current || reflowLock.current) return
    const page = pages.find(item => item.id === activePage)
    if (!page) return
    if (format === 'pdf' && !recordMode) { setPdfRecordChoice({ overrides: new Map(displayOverrides), quality }); return }
    exportLock.current = true
    setExportProgress({ phase: 'rendering', completed: 0, total: format === 'pdf' ? pages.length : 1 })
    setExporting(true)
    try {
      const output = await save({ defaultPath: exportFileName(assets, format), filters: [{ name: format.toUpperCase(), extensions: [format] }] })
      if (!output) return
      const generation = ++exportGeneration.current
      closeReviewSaveNotice()
      toast.destroy('review-save')
      const record = createReviewRecord({ assets, pages, activePage, metadata: batchMetadataRef.current, layoutBounds, arrangementSort, defaultArrangementIds, sourceBatchId: currentBatchIdRef.current ?? undefined }, displayState, format, output, recordMode === 'new' ? undefined : reviewIdentity.current)
      const result = await exportAndRecord(record, async () => {
        if (format === 'pdf') await exportPdf(pages, assets, output, batchMetadataRef.current, setExportProgress, displayOverrides, layoutBounds, displayState.accessoryVisuals, displayState.visualScales, quality, currentBatchIdRef.current ?? undefined)
        else await exportPage({ ...page, id: pages.findIndex(candidate => candidate.id === page.id) + 1 }, assets, output, format, batchMetadataRef.current, pages.length, displayOverrides, layoutBounds, displayState.accessoryVisuals, displayState.visualScales, currentBatchIdRef.current ?? undefined)
        setExporting(false)
        setSavingReview(true)
      })
      reviewIdentity.current = { id: record.id, sourceRecordId: record.sourceRecordId, paymentStatus: record.paymentStatus }
      reviewOutput.current = output
      reviewFormat.current = format
      if (result.saved) {
        onRecordSaved?.()
        toast.success('导出完成，已保存到示意图审核')
      } else {
        const retry = async () => {
          if (exportLock.current || reviewSaveLock.current || generation !== exportGeneration.current) return
          reviewSaveLock.current = true
          setSavingReview(true)
          try { await saveReviewRecord(record); onRecordSaved?.(); closeReviewSaveNotice(); toast.success('审核记录已保存') }
          catch (error) { toast.error(`审核记录保存失败：${String(error)}`) }
          finally { reviewSaveLock.current = false; setSavingReview(false) }
        }
        reviewSaveNotice.current = toast.error({ key: 'review-save', duration: 0, content: <span>文件已导出，审核记录保存失败：{String(result.error)} <Button size="small" onClick={() => void retry()}>重试保存记录</Button></span> })
      }
    } catch (error) { toast.error(String(error)) }
    finally { exportLock.current = false; setExporting(false); setSavingReview(false) }
  }
  const choosePdfRecord = (mode: 'new' | 'overwrite') => {
    const choice = pdfRecordChoice
    setPdfRecordChoice(null)
    if (choice) void exportCurrent('pdf', choice.overrides, choice.quality, mode)
  }
  const pdfRecordDialog = pdfRecordChoice ? <Modal title="导出 PDF" open={Boolean(pdfRecordChoice)} onCancel={() => setPdfRecordChoice(null)} footer={<><Button onClick={() => setPdfRecordChoice(null)}>取消</Button><Button onClick={() => choosePdfRecord('overwrite')}>导出 PDF</Button><Button type="primary" onClick={() => choosePdfRecord('new')}>生成新记录并导出</Button></>}>
    <p>是否生成新的示意图审核记录？</p><p>导出 PDF 会覆盖当前审核记录；尚无记录时创建首条记录。</p>
  </Modal> : null
  if (screen === 'arrange') return <ProductGroupingContext.Provider value={grouping}>{pdfRecordDialog}{externalImportDialog}<ArrangePage onChangePage={next => setPages(current => current.map(page => page.id === next.id ? next : page))} onReorderPages={reorderPages} onDeletePage={deleteEmptyPage} onDeleteAsset={id => { const asset = assetsRef.current.find(asset => asset.id === id); return asset ? deleteAssetFromBatch(asset) : Promise.resolve() }} onBackgroundChange={(scope, color, ids) => setPages(current => recolorBackground(current, activePage, ids, scope, color))} onHorizontalGroup={itemId => void horizontalGroup(itemId)} onShowBack={showArtworkBack} onResizeGroup={(groupId, rect) => void resizeGroup(groupId, rect)} processingLabel={reflowing ? '正在调整块布局及后续页面…' : undefined} displayState={displayState} onDisplayStateChange={setDisplayState} context={context} assets={assets} batchId={currentBatchId ?? undefined} pages={pages} activePage={activePage} selectedItem={selectedItem} selectedGroupIds={selectedGroupIds} onSelectPage={id => { setActivePage(id); setSelectedItem(null) }} onSelectItem={id => { setSelectedItem(id); setSelectedGroupIds([]) }} onSelectGroup={selectGroup} onChangeRulers={(ids, patch) => setPages(current => current.map(page => page.id === activePage ? updateSelectedRulers(page, ids, patch, new Map(assets.map(asset => [asset.id, asset]))) : page))} onChangeRuler={changeRuler} onEditText={editCanvasText} onChangeItem={updatePageItem} onReplaceArtwork={replaceCanvasImage} replacingArtwork={busy || reflowing} onDropAsset={addAssetToPage} onUpload={() => void upload()} uploadDropActive={dropActive} poolFocusAssetId={arrangementPoolFocusId} onDeleteGroups={deleteCanvasGroups} onDeleteItems={deleteCanvasItems} onConfirmAssetAttributes={confirmArrangeAttributes} onAddPage={addPage} onRefresh={refreshArrangement} onCombine={combineSelectedGroups} onBack={() => { setSelectedGroupIds([]); setUploadFromArrange(true); setScreen('upload') }} onBackToHistory={discardBatch} onSave={saveArrangementReview} onExport={exportCurrent} exporting={exporting} savingReview={savingReview} exportProgress={exportProgress} metadata={batchMetadata} onMetadataChange={value => setBatchMetadata(current => ({ ...current, ...value }))} layoutBounds={layoutBounds} onBoundsChange={changeLayoutBounds} onAddHeaderBlock={addHeaderBlock} onChangeHeaderBlock={changeHeaderBlock} onRemoveHeaderBlock={removeHeaderBlock}/></ProductGroupingContext.Provider>
  return <ProductGroupingContext.Provider value={grouping}>{externalImportDialog}<main className={`product-upload-page ${showProductCategories ? 'has-product-categories' : ''} ${uploadFromArrange ? 'upload-page-enter-left' : ''} history-transition-${historyTransition}`}>{context}{showProductCategories && <ProductCategoryNav assets={assets} products={productConfigs} value={category} onChange={changeCategory} disabled={busy || savingBatch || guideActive}/>}<section className="uploaded-assets-panel" inert={savingBatch || transferring}><div className="upload-page-title">{batchOpen && <Button className="batch-back-button" type="text" icon={<ArrowLeft size={18}/>} aria-label="返回批次列表" title="返回批次列表并清除未保存内容" onClick={discardBatch} disabled={busy || savingBatch || confirmingReview || classifying || guideActive}/>}<div><h1>{batchOpen ? '当前批次图片' : schematicCopy.recent}</h1>{batchOpen ? <><Tag color="blue">共 {assets.length} 张</Tag>{isAdmin && currentBatchOwnerName && currentBatchOwnerName !== userName && <Tag color="gold">归属：{currentBatchOwnerName}</Tag>}</> : <p>默认不加载历史记录，请直接上传图片。</p>}</div>{batchOpen && <div className="batch-summary"><Button type="default" size="small" onClick={() => selectAssets(allAssetsSelected ? new Set() : new Set(visibleAssets.map(asset => asset.id)))} disabled={!assets.length || busy || savingBatch || confirmingReview || classifying || guideActive}>{allAssetsSelected ? '取消全选' : '全选'}</Button><Popconfirm title={`删除选中的 ${selectedAssetIds.size} 张图片？`} description="删除后将从当前批次中移除，无法在列表中恢复。" okText="删除" cancelText="取消" okButtonProps={{ danger: true }} onConfirm={() => void deleteSelectedAssets()}><Button type="default" danger size="small" icon={<Trash2 size={14}/>} aria-label="删除选中图片" disabled={!selectedAssetIds.size || busy || savingBatch || transferring || confirmingReview || classifying || guideActive || grouping.saving}>删除</Button></Popconfirm><Button type="default" size="small" onClick={() => guideActive ? grouping.cancelGuide() : setSelectedAssetIds(new Set())} title={guideActive ? "退出引导并放弃未保存的修改，保留已保存内容" : undefined} disabled={!selectedAssetIds.size || busy || savingBatch || confirmingReview || classifying || grouping.saving}>取消选择</Button><Button type="primary" size="small" loading={savingBatch} onClick={() => void (guideActive ? grouping.persist(false) : saveBatch())} disabled={!assets.length || busy || savingBatch || confirmingReview || classifying || grouping.saving}>保存批次</Button></div>}</div>{batchOpen && <UploadImageList assets={visibleAssets} allAssets={assets} products={productConfigs} selectedIds={selectedAssetIds} onSelectionChange={selectAssets} disabled={busy || savingBatch || transferring} onDelete={deleteAssetFromBatch} onReplace={replaceImage} batchId={currentBatchId ?? undefined}/>}<BatchHistoryPanel active={!batchOpen} openingId={loadingBatchId} progress={batchLoadProgress} onOpen={record => void openBatch(record)} userName={userName} isAdmin={isAdmin} onSharedRecordsChanged={onSharedRecordsChanged} onTransferringChange={setTransferring}/></section><div className="upload-column"><UploadPanel busy={busy || savingBatch || transferring || Boolean(loadingBatchId)} dropActive={dropActive} progress={progress} metadata={batchMetadata} onMetadataChange={setBatchMetadata} onUpload={() => void upload()} batchOpen={batchOpen} activeTab={uploadPanelTab} onTabChange={setUploadPanelTab} selectedAssetIds={selectedAssetIds} onConfirmAttributes={confirmAttributes} assets={assets} batchId={currentBatchId ?? undefined}/><Button className="generate-schematic-button" type="primary" size="large" icon={classifying ? <Loading size="small" inline /> : undefined} disabled={!assets.length || busy || savingBatch || confirmingReview || classifying || guideActive} onClick={() => void openReview()}>{classifying ? '正在分类…' : '生成示意图'}</Button></div><ReviewAssetPicker open={reviewOpen} assets={orderAssetsByProductGroup(assets)} batchId={currentBatchId ?? undefined} selectedIds={reviewSelectedIds} confirming={confirmingReview} onChange={setReviewSelectedIds} onCancel={() => { if (!confirmingReview) { setReviewOpen(false); setClassifiedAssets(null); setReviewSelectedIds(new Set()) } }} onConfirm={() => void confirmReview()} /></main></ProductGroupingContext.Provider> }





















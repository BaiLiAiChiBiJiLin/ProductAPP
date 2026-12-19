import { isTauri } from '@tauri-apps/api/core'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { Alert, Button, Checkbox, Dropdown, Modal, Popconfirm, Segmented, Select, Space, message } from 'antd'
import { ArrowRight, ChevronDown, Circle, Crosshair, Download, FolderOpen, Image, Layers, PanelBottom, Scan, X } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import ModulePage from '../../components/ModulePage'
import ImageEditCanvas from './ImageEditCanvas'
import ImageEditInspector from './ImageEditInspector'
import { artworkSvgRequest, desktopImageEditService, exportLabel } from './imageEditService'
import { initialBackground, initialOptions, linkArtworkDimensions, processingModes, settingsError } from './imageEditSettings'
import { attachmentGeometry, positionPreset, roundPreset, type AttachmentHandle, type HolePositionPreset } from './attachmentGeometry'
import { contourVertexCount, extractControlNodes, smoothContour, type ContourEditTool } from './contourEditing'
import type {
  ArtworkBatch, Background, Contour, EditTab, ExportKind, ImageEditOptions, ImageEditService,
  ImportedArtwork, Point, ProcessedArtwork, ProcessMode, RoundHoleItem,
} from './types'
import './image-edit.css'
import { recordImageEditActivity, type ImageEditWorkItem } from './workActivity'

type Artwork = {
  source: ImportedArtwork
  checked: boolean
  sendError?: string
  importedAt: number
  handedOff?: boolean
  workScope?: string
  settings: ImageEditOptions
  settingsRevision: number
  autoBaseGeometry?: Contour
  contourUndo: (Contour | undefined)[]
  contourRedo: (Contour | undefined)[]
  attachmentUndo: Partial<ImageEditOptions>[]
  background: Background
  mask?: ImportedArtwork
}
type Preview = { id: number; url: string }
type Result = { id: number; key: string; output?: ProcessedArtwork; error?: string }

const SUPPORTED_ARTWORK_EXT = /\.(png|jpe?g|webp|psd|pdf|ai)$/i

const tabs: { value: EditTab; label: React.ReactNode }[] = [
  { value: 'canvas', label: <><Scan size={15} />画布</> },
  { value: 'holes', label: <><Crosshair size={15} />孔/插口</> },
  { value: 'background', label: <><Image size={15} />背景</> },
  { value: 'whiteInk', label: <><Layers size={15} />白墨</> },
]
const importModeCards: { value: ProcessMode; title: string; desc: string; icon: React.ReactNode }[] = [
  { value: 'outline', title: '巡边', desc: '仅生成外轮廓切割线', icon: <Scan size={22} /> },
  { value: 'roundHole', title: '巡边 + 孔', desc: '生成巡边并添加圆孔（默认 ϕ3/7mm，支持多孔位）', icon: <Circle size={22} /> },
  { value: 'standee', title: '巡边 + 插口', desc: '生成巡边并在底部自动吸附立牌插口', icon: <PanelBottom size={22} /> },
]
const emptyOptions = initialOptions({ widthPx: 1, heightPx: 1 })
const emptyGeometry: ProcessedArtwork['baseGeometry'] = []
const autoTraceResetKeys: (keyof ImageEditOptions)[] = [
  'targetWidthMm', 'targetHeightMm',
  'outlineShape', 'outlineOffsetMm', 'alphaThreshold', 'toolDiameterMm', 'bridgeWidthMm', 'smoothingMm',
]
const attachmentKeys = [
  'mode', 'holes', 'position', 'holeDiameterMm', 'holeOuterDiameterMm', 'holeEdgeClearanceMm',
  'standeeWidthMm', 'standeeHeightMm', 'standeeStepHeightMm',
] as const

function scaleAttachmentPositions(options: Partial<ImageEditOptions>, scale: number): Partial<ImageEditOptions> {
  const scalePoint = ({ x, y }: Point): Point => ({ x: x * scale, y: y * scale })
  return {
    ...options,
    ...(options.position ? { position: scalePoint(options.position) } : {}),
    ...(options.holes?.length ? { holes: options.holes.map(hole => ({ ...hole, ...scalePoint(hole) })) } : {}),
  }
}

function assetRevisions({ source, mask, background }: Artwork) {
  return [source.revision, ...(mask ? [mask.revision] : []), ...(background.image ? [background.image.revision] : [])]
}

function nextHoleId(holes: RoundHoleItem[]) {
  let max = 0
  for (const hole of holes) {
    const match = /^hole-(\d+)$/.exec(hole.id)
    if (match) max = Math.max(max, Number(match[1]))
  }
  return `hole-${max + 1}`
}

type Props = {
  active?: boolean
  service?: ImageEditService
  onImportToSchematic?: (request: ArtworkBatch) => Promise<void>
  schematicWorking?: boolean
  workScope?: string
  onWorkQueueChange?: (scope: string, items: ImageEditWorkItem[]) => void
}

export default function ImageEditPage({ active = true, service = desktopImageEditService, onImportToSchematic, schematicWorking, workScope, onWorkQueueChange }: Props) {
  const [notice, noticeContext] = message.useMessage()
  const modeControlId = useId()
  const [items, setItems] = useState<Artwork[]>([])
  const [selected, setSelected] = useState<number>()
  const [tab, setTab] = useState<EditTab>('canvas')
  const [importMode, setImportMode] = useState<ProcessMode>('outline')
  const [importModalOpen, setImportModalOpen] = useState(false)
  const [pendingDropPaths, setPendingDropPaths] = useState<string[]>()
  const [dropActive, setDropActive] = useState(false)
  const [selectedHoleId, setSelectedHoleId] = useState<string>()
  const [contourTool, setContourTool] = useState<ContourEditTool>('view')
  const [brushRadiusMm, setBrushRadiusMm] = useState(3)
  const [artworkPreview, setArtworkPreview] = useState<Preview>()
  const [backgroundPreview, setBackgroundPreview] = useState<Preview>()
  const [result, setResult] = useState<Result>()
  const [lastPreview, setLastPreview] = useState<{ id: number; artworkSizeKey: string; output: ProcessedArtwork }>()
  const [retry, setRetry] = useState(0)
  const [busy, setBusy] = useState<'import' | 'layer' | 'export' | 'remove' | 'send'>()
  const [progress, setProgress] = useState<{ done: number; total: number }>()
  const workspaceRef = useRef<HTMLDivElement>(null)
  const busyRef = useRef(busy)
  busyRef.current = busy
  const importModalOpenRef = useRef(importModalOpen)
  importModalOpenRef.current = importModalOpen
  const importModeRef = useRef(importMode)
  importModeRef.current = importMode
  const queue = useRef(Promise.resolve())
  const previewQueue = useRef(Promise.resolve())
  const processed = useRef(new Map<string, ProcessedArtwork>())
  const selectedItem = items.find(item => item.source.revision === selected)
  const settings = selectedItem?.settings
  const artworkSizeKey = settings ? `${settings.widthMm}:${settings.heightMm}` : ''
  const settingsRevision = selectedItem?.settingsRevision
  const backgroundId = selectedItem?.background.image?.revision
  const validation = settings ? settingsError(settings) : ''
  const serializedOptions = settings ? JSON.stringify({ ...settings, whiteInk: tab === 'whiteInk' && settings.whiteInk, whiteInkOpacity: 0.38 }) : ''
  const processKey = `${selected}:${settingsRevision ?? 0}:${serializedOptions}`
  const available = service.available()
  const importing = busy === 'import'
  const currentResult = result?.id === selected && result?.key === processKey ? result : undefined
  const selectedPreview = lastPreview?.id === selected ? lastPreview : undefined
  const sizeChanged = selectedPreview !== undefined && selectedPreview.artworkSizeKey !== artworkSizeKey
  const output = sizeChanged ? undefined : selectedPreview?.output
  const baseGeometry = output?.baseGeometry ?? emptyGeometry
  const attachment = useMemo(() => attachmentGeometry(baseGeometry), [baseGeometry])
  const attachmentOptions = settings ?? emptyOptions
  const defaultPoint = positionPreset(attachmentOptions, attachmentOptions.mode === 'standee' ? 1 : 0.13, output?.placement)

  const roundHoles = useMemo<RoundHoleItem[]>(() => {
    if (attachmentOptions.mode !== 'roundHole') return []
    if (attachmentOptions.holes.length > 0) return attachmentOptions.holes
    const positions = attachmentOptions.position
      ? [attachmentOptions.position]
      : currentResult?.output?.holes.length ? currentResult.output.holes : [defaultPoint]
    return positions.map((point, index) => ({
      id: `hole-${index + 1}`,
      x: point.x,
      y: point.y,
      diameterMm: attachmentOptions.holeDiameterMm,
      outerDiameterMm: attachmentOptions.holeOuterDiameterMm,
      edgeClearanceMm: attachmentOptions.holeEdgeClearanceMm,
    }))
  }, [attachmentOptions, currentResult?.output?.holes, defaultPoint])

  const activeHoleId = attachmentOptions.mode === 'roundHole'
    ? (roundHoles.find(h => h.id === selectedHoleId)?.id ?? roundHoles[0]?.id)
    : undefined

  const standeePosition = attachmentOptions.position ?? currentResult?.output?.holes[0] ?? defaultPoint

  const holeHandles = useMemo<AttachmentHandle[]>(() => {
    if (sizeChanged || tab !== 'holes' || attachmentOptions.mode === 'outline') return []
    if (attachmentOptions.mode === 'standee') {
      return [{ ...attachment.position(attachmentOptions, standeePosition), id: 'standee-1' }]
    }
    return roundHoles
      .filter(hole => hole.diameterMm > 0)
      .map(hole => ({
        ...attachment.positionRoundHole(hole, { x: hole.x, y: hole.y }),
        id: hole.id,
      }))
  }, [attachment, attachmentOptions, roundHoles, sizeChanged, standeePosition, tab])

  const sparseBaseContour = useMemo(
    () => (baseGeometry.length > 0 ? extractControlNodes(baseGeometry) : undefined),
    [baseGeometry],
  )
  const safeBaseContour = selectedItem?.autoBaseGeometry ?? (!settings?.customOutline && baseGeometry.length > 0 ? baseGeometry : undefined)
  const editableContour = settings?.customOutline ?? sparseBaseContour
  const contourNodes = useMemo(() => editableContour ? contourVertexCount(editableContour) : 0, [editableContour])

  useEffect(() => {
    if (!onWorkQueueChange || !workScope) return
    onWorkQueueChange(workScope, items.filter(item => item.workScope === workScope && (!item.handedOff || item.sendError))
      .map(item => ({ fileName: item.source.fileName, importedAt: item.importedAt, error: item.sendError })))
  }, [items, onWorkQueueChange, workScope])

  const importArtworkPaths = useCallback(async (paths: string[], chosenMode: ProcessMode) => {
    if (!paths.length) return
    setImportModalOpen(false)
    setPendingDropPaths(undefined)
    setImportMode(chosenMode)
    setBusy('import')
    try {
      setResult(undefined)
      let failures = 0
      let lastFailure = ''
      setProgress({ done: 0, total: paths.length })
      for (const [index, path] of paths.entries()) {
        try {
          const source = await service.importArtwork(path)
          const importedAt = Date.now()
          setItems(current => [...current, {
            source, checked: true, settings: initialOptions(source, chosenMode),
            settingsRevision: 0, contourUndo: [], contourRedo: [], attachmentUndo: [], background: initialBackground, importedAt, workScope,
          }])
          recordImageEditActivity(workScope, 'imported', importedAt)
          setSelected(current => current ?? source.revision)
        } catch (error) {
          failures += 1
          lastFailure = `${path.split(/[\\/]/).at(-1)}：${String(error)}`
        } finally {
          setProgress({ done: index + 1, total: paths.length })
        }
      }
      if (failures) void notice.error(`${failures} 张图稿导入失败。${lastFailure}`)
    } catch (error) {
      void notice.error(String(error))
    } finally {
      setProgress(undefined)
      setBusy(undefined)
    }
  }, [notice, service, workScope])

  const handleDroppedPaths = useCallback((rawPaths: string[]) => {
    if (busyRef.current) return
    const valid = rawPaths.filter(item => SUPPORTED_ARTWORK_EXT.test(item))
    if (!valid.length) {
      void notice.warning('请拖入 PNG、JPG、WebP、PSD、PDF 或 AI 格式图稿')
      return
    }
    if (importModalOpenRef.current) {
      void importArtworkPaths(valid, importModeRef.current)
    } else {
      setPendingDropPaths(valid)
      setImportModalOpen(true)
    }
  }, [importArtworkPaths, notice])

  useEffect(() => {
    if (!active || !available) {
      setDropActive(false)
      return
    }
    if (!isTauri()) return
    let disposed = false
    let unlisten = () => {}
    void getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (disposed || !active || busyRef.current) return
      if (payload.type === 'leave') {
        setDropActive(false)
        return
      }
      const bounds = workspaceRef.current?.getBoundingClientRect()
      const ratio = window.devicePixelRatio || 1
      const inside = importModalOpenRef.current || (
        !!bounds
        && payload.position.x / ratio >= bounds.left
        && payload.position.x / ratio <= bounds.right
        && payload.position.y / ratio >= bounds.top
        && payload.position.y / ratio <= bounds.bottom
      )
      if (payload.type !== 'drop') {
        setDropActive(inside)
        return
      }
      setDropActive(false)
      if (!inside) return
      handleDroppedPaths(payload.paths)
    }).then(stop => {
      if (disposed) stop()
      else unlisten = stop
    }).catch(() => {})
    return () => {
      disposed = true
      unlisten()
    }
  }, [active, available, handleDroppedPaths])

  useEffect(() => {
    if (selected === undefined) return
    let cancelled = false
    previewQueue.current = previewQueue.current.then(async () => {
      if (cancelled) return
      try {
        const url = await service.loadPreview(selected)
        if (!cancelled) setArtworkPreview({ id: selected, url })
      } catch (error) {
        if (!cancelled) void notice.error(String(error))
      }
    })
    return () => { cancelled = true }
  }, [selected, service, notice])

  useEffect(() => {
    if (backgroundId === undefined) return
    let cancelled = false
    previewQueue.current = previewQueue.current.then(async () => {
      if (cancelled) return
      try {
        const url = await service.loadPreview(backgroundId)
        if (!cancelled) setBackgroundPreview({ id: backgroundId, url })
      } catch (error) {
        if (!cancelled) void notice.error(String(error))
      }
    })
    return () => { cancelled = true }
  }, [backgroundId, service, notice])

  useEffect(() => {
    if (selected === undefined || !serializedOptions || validation || importing) return
    const cached = processed.current.get(processKey)
    if (cached) {
      setResult({ id: selected, key: processKey, output: cached })
      setLastPreview({ id: selected, artworkSizeKey, output: cached })
      if (!settings?.customOutline && cached.baseGeometry.length > 0 && !selectedItem?.autoBaseGeometry) {
        setItems(current => current.map(item =>
          item.source.revision === selected ? { ...item, autoBaseGeometry: cached.baseGeometry } : item,
        ))
      }
      return
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      queue.current = queue.current.then(async () => {
        if (cancelled) return
        try {
          const parsedOptions = JSON.parse(serializedOptions) as ImageEditOptions
          const nextOutput = await service.processArtwork(selected, parsedOptions)
          if (!cancelled) {
            const cache = processed.current
            if (cache.size >= 8) cache.delete(cache.keys().next().value!)
            cache.set(processKey, nextOutput)
            setResult({ id: selected, key: processKey, output: nextOutput })
            setLastPreview({ id: selected, artworkSizeKey, output: nextOutput })
            if (!parsedOptions.customOutline && nextOutput.baseGeometry.length > 0) {
              setItems(current => current.map(item =>
                item.source.revision === selected ? { ...item, autoBaseGeometry: nextOutput.baseGeometry } : item,
              ))
            }
          }
        } catch (error) {
          if (!cancelled) setResult({ id: selected, key: processKey, error: String(error) })
        }
      })
    }, 120)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [selected, service, processKey, artworkSizeKey, serializedOptions, validation, retry, importing])

  function update(id: number, change: (item: Artwork) => Artwork) {
    setItems(current => current.map(item => item.source.revision === id ? change(item) : item))
  }

  function updateOptions(id: number, change: Partial<ImageEditOptions>) {
    const affectsOutput = Object.keys(change).some(key => key !== 'whiteInkOpacity')
    update(id, item => {
      const previous = item.settings
      const dimensions = linkArtworkDimensions(item.source, change)
      const scale = change.widthMm !== undefined ? change.widthMm / previous.widthMm
        : change.heightMm !== undefined ? change.heightMm / previous.heightMm : 1
      if (!Number.isFinite(scale) || scale <= 0) return item
      const resized = scale !== 1
      const resetsCustomOutline = resized || autoTraceResetKeys.some(key => key in change)
      const scaledSettings = resized ? scaleAttachmentPositions(previous, scale) : previous
      const previousAttachment = attachmentKeys.filter(key => key in change && change[key] !== item.settings[key])
        .map(key => [key, item.settings[key]])
      const attachmentUndo = previousAttachment.length
        ? [...item.attachmentUndo.slice(-29), Object.fromEntries(previousAttachment)]
        : item.attachmentUndo
      return {
        ...item,
        settings: {
          ...item.settings,
          ...scaledSettings,
          ...dimensions,
          ...(resetsCustomOutline ? { customOutline: undefined, customOutlineReferenceSize: undefined } : {}),
        },
        ...(resetsCustomOutline ? { autoBaseGeometry: undefined, contourUndo: [], contourRedo: [] } : {}),
        attachmentUndo: resized ? attachmentUndo.map(step => scaleAttachmentPositions(step, scale)) : attachmentUndo,
        settingsRevision: affectsOutput ? item.settingsRevision + 1 : item.settingsRevision,
      }
    })
  }

  function undoAttachment() {
    if (selected === undefined) return
    update(selected, item => {
      const previous = item.attachmentUndo.at(-1)
      if (!previous) return item
      return {
        ...item,
        settings: { ...item.settings, ...previous },
        settingsRevision: item.settingsRevision + 1,
        attachmentUndo: item.attachmentUndo.slice(0, -1),
      }
    })
  }

  function placeRoundHole(hole: RoundHoleItem, preset: HolePositionPreset) {
    const position = preset === 'top'
      ? attachment.positionRoundHole(hole, positionPreset(attachmentOptions, 0.07, output?.placement), true)
      : attachment.centeredRoundHole(preset === 'bottomCenter')
    if (position) updateRoundHole(hole.id, { x: position.x, y: position.y })
    else void notice.warning('当前轮廓没有与中心线相交的外沿。')
  }

  function commitContour(nextContour: Contour | undefined) {
    if (selected === undefined) return
    const refSize: [number, number] | undefined = nextContour
      ? (output ? [output.placement[2], output.placement[3]] : settings ? [settings.widthMm, settings.heightMm] : undefined)
      : undefined
    const nextAttachment = nextContour ? attachmentGeometry(nextContour) : undefined
    update(selected, item => {
      let nextHoles = item.settings.holes
      let nextPosition = item.settings.position
      if (nextAttachment && item.settings.mode === 'roundHole' && item.settings.holes.length > 0) {
        nextHoles = item.settings.holes.map(hole => {
          const snapped = nextAttachment.positionRoundHole(hole, { x: hole.x, y: hole.y })
          return { ...hole, x: Number(snapped.x.toFixed(3)), y: Number(snapped.y.toFixed(3)) }
        })
        nextPosition = nextHoles[0] ? { x: nextHoles[0].x, y: nextHoles[0].y } : nextPosition
      }
      return {
        ...item,
        contourUndo: [...item.contourUndo.slice(-29), item.settings.customOutline],
        contourRedo: [],
        settings: {
          ...item.settings,
          customOutline: nextContour,
          customOutlineReferenceSize: refSize,
          holes: nextHoles,
          position: nextPosition,
        },
        settingsRevision: item.settingsRevision + 1,
      }
    })
  }

  function undoContour() {
    if (selected === undefined || !selectedItem?.contourUndo.length) return
    update(selected, item => {
      if (!item.contourUndo.length) return item
      const previous = item.contourUndo[item.contourUndo.length - 1]
      const refSize: [number, number] | undefined = previous
        ? (item.settings.customOutlineReferenceSize ?? (output ? [output.placement[2], output.placement[3]] : [item.settings.widthMm, item.settings.heightMm]))
        : undefined
      return {
        ...item,
        contourUndo: item.contourUndo.slice(0, -1),
        contourRedo: [...item.contourRedo, item.settings.customOutline],
        settings: { ...item.settings, customOutline: previous, customOutlineReferenceSize: refSize },
        settingsRevision: item.settingsRevision + 1,
      }
    })
  }

  function redoContour() {
    if (selected === undefined || !selectedItem?.contourRedo.length) return
    update(selected, item => {
      if (!item.contourRedo.length) return item
      const next = item.contourRedo[item.contourRedo.length - 1]
      const refSize: [number, number] | undefined = next
        ? (item.settings.customOutlineReferenceSize ?? (output ? [output.placement[2], output.placement[3]] : [item.settings.widthMm, item.settings.heightMm]))
        : undefined
      return {
        ...item,
        contourRedo: item.contourRedo.slice(0, -1),
        contourUndo: [...item.contourUndo, item.settings.customOutline],
        settings: { ...item.settings, customOutline: next, customOutlineReferenceSize: refSize },
        settingsRevision: item.settingsRevision + 1,
      }
    })
  }

  function globalSmoothContour() {
    if (!editableContour?.length) return
    const smoothed = smoothContour(editableContour, 1.35, safeBaseContour, settings?.outlineOffsetMm ?? 2)
    if (smoothed !== editableContour || !settings?.customOutline) commitContour(smoothed)
  }

  function updateAttachment(change: Partial<ImageEditOptions>) {
    if (selected === undefined) return
    updateOptions(selected, change)
  }

  function updateRoundHole(id: string, change: Partial<RoundHoleItem>) {
    const nextHoles = roundHoles.map(hole => {
      if (hole.id !== id) return hole
      const merged = { ...hole, ...change }
      if ('x' in change || 'y' in change || 'diameterMm' in change || 'outerDiameterMm' in change || 'edgeClearanceMm' in change) {
        const clamped = attachment.positionRoundHole(merged, { x: merged.x, y: merged.y })
        return { ...merged, x: Number(clamped.x.toFixed(3)), y: Number(clamped.y.toFixed(3)) }
      }
      return merged
    })
    const active = nextHoles.find(h => h.id === id) ?? nextHoles[0]
    updateAttachment({
      mode: 'roundHole',
      holes: nextHoles,
      position: nextHoles[0] ? { x: nextHoles[0].x, y: nextHoles[0].y } : null,
      ...(active ? {
        holeDiameterMm: active.diameterMm,
        holeOuterDiameterMm: active.outerDiameterMm,
        holeEdgeClearanceMm: active.edgeClearanceMm,
      } : {}),
    })
  }

  function addRoundHole() {
    if (selected === undefined) return
    const [px, py, pw, ph] = output?.placement ?? [0, 0, attachmentOptions.widthMm, attachmentOptions.heightMm]
    const active = roundHoles.find(h => h.id === activeHoleId) ?? roundHoles[roundHoles.length - 1]
    const diameterMm = active?.diameterMm ?? attachmentOptions.holeDiameterMm
    const outerDiameterMm = active?.outerDiameterMm ?? attachmentOptions.holeOuterDiameterMm
    const edgeClearanceMm = active?.edgeClearanceMm ?? attachmentOptions.holeEdgeClearanceMm
    const candidates: Point[] = [
      { x: px + pw * 0.5, y: py + ph * 0.13 },
      { x: px + pw * 0.5, y: py + ph * 0.87 },
      { x: px + pw * 0.25, y: py + ph * 0.13 },
      { x: px + pw * 0.75, y: py + ph * 0.13 },
      { x: px + pw * 0.25, y: py + ph * 0.87 },
      { x: px + pw * 0.75, y: py + ph * 0.87 },
    ]
    const minSpacing = Math.max(diameterMm + edgeClearanceMm * 2, outerDiameterMm ?? 7) + 2
    let chosen = candidates.find(pt =>
      roundHoles.every(existing => Math.hypot(existing.x - pt.x, existing.y - pt.y) >= minSpacing)
    )
    if (!chosen) {
      const base = active ?? { x: px + pw * 0.5, y: py + ph * 0.13 }
      chosen = { x: base.x + minSpacing, y: base.y }
    }
    const template = { diameterMm, outerDiameterMm, edgeClearanceMm }
    const snapped = attachment.positionRoundHole(template, chosen)
    const id = nextHoleId(roundHoles)
    const nextHole: RoundHoleItem = {
      id,
      x: Number(snapped.x.toFixed(3)),
      y: Number(snapped.y.toFixed(3)),
      ...template,
    }
    const nextHoles = [...roundHoles, nextHole]
    setSelectedHoleId(id)
    updateAttachment({
      mode: 'roundHole',
      holes: nextHoles,
      position: { x: nextHoles[0].x, y: nextHoles[0].y },
    })
  }

  function removeRoundHole(id: string) {
    if (roundHoles.length <= 1) return
    const idx = roundHoles.findIndex(h => h.id === id)
    const nextHoles = roundHoles.filter(h => h.id !== id)
    const nextSelected = nextHoles[Math.min(idx, nextHoles.length - 1)]
    setSelectedHoleId(nextSelected?.id)
    updateAttachment({
      mode: 'roundHole',
      holes: nextHoles,
      position: nextHoles[0] ? { x: nextHoles[0].x, y: nextHoles[0].y } : null,
    })
  }

  function changeArtworkMode(mode: ProcessMode) {
    if (mode === attachmentOptions.mode) return
    const restoreRoundHole = mode === 'roundHole' && attachmentOptions.holeDiameterMm === 0
    setSelectedHoleId(undefined)
    updateAttachment({ ...(restoreRoundHole ? roundPreset : {}), mode, position: null, holes: [] })
  }

  function applyRoundPreset() {
    if (attachmentOptions.mode === 'roundHole' && roundHoles.length > 0) {
      const targetId = activeHoleId ?? roundHoles[0].id
      const target = roundHoles.find(h => h.id === targetId) ?? roundHoles[0]
      if (roundHoles.length === 1 && target.diameterMm === roundPreset.holeDiameterMm
        && target.outerDiameterMm === roundPreset.holeOuterDiameterMm) return
      const nextHoles = roundHoles.map(hole => {
        if (hole.id !== targetId) return hole
        const updated = {
          ...hole,
          diameterMm: roundPreset.holeDiameterMm,
          outerDiameterMm: roundPreset.holeOuterDiameterMm,
          edgeClearanceMm: roundPreset.holeEdgeClearanceMm,
        }
        const snapped = attachment.positionRoundHole(updated, { x: updated.x, y: updated.y })
        return { ...updated, x: Number(snapped.x.toFixed(3)), y: Number(snapped.y.toFixed(3)) }
      })
      updateAttachment({
        ...roundPreset,
        mode: 'roundHole',
        holes: nextHoles,
        position: { x: nextHoles[0].x, y: nextHoles[0].y },
      })
      return
    }
    const next = { ...attachmentOptions, ...roundPreset, mode: 'roundHole' as const }
    const preferred = positionPreset(next, 0.13, output?.placement)
    const { x, y } = attachment.position(next, preferred)
    const firstHole: RoundHoleItem = {
      id: 'hole-1',
      x: Number(x.toFixed(3)),
      y: Number(y.toFixed(3)),
      diameterMm: roundPreset.holeDiameterMm,
      outerDiameterMm: roundPreset.holeOuterDiameterMm,
      edgeClearanceMm: roundPreset.holeEdgeClearanceMm,
    }
    setSelectedHoleId('hole-1')
    updateAttachment({ ...roundPreset, mode: 'roundHole', holes: [firstHole], position: { x: firstHole.x, y: firstHole.y } })
  }

  async function confirmImportModal(chosenMode: ProcessMode) {
    if (pendingDropPaths?.length) {
      await importArtworkPaths(pendingDropPaths, chosenMode)
      return
    }
    setImportModalOpen(false)
    setImportMode(chosenMode)
    setBusy('import')
    try {
      const paths = await service.selectFiles('artwork')
      setBusy(undefined)
      if (!paths.length) return
      await importArtworkPaths(paths, chosenMode)
    } catch (error) {
      setBusy(undefined)
      void notice.error(String(error))
    }
  }

  async function removeItems(remove: Artwork[]) {
    setBusy('remove')
    try {
      await service.removeArtworks(remove.flatMap(assetRevisions))
      const removed = new Set(remove.map(item => item.source.revision))
      for (const key of processed.current.keys()) {
        if (removed.has(Number(key.split(':', 1)[0]))) processed.current.delete(key)
      }
      const rest = items.filter(item => !removed.has(item.source.revision))
      setItems(rest)
      setSelected(current => removed.has(current ?? -1) ? rest[Math.min(items.findIndex(item => item.source.revision === current), rest.length - 1)]?.source.revision : current)
      if (result && removed.has(result.id)) setResult(undefined)
      if (lastPreview && removed.has(lastPreview.id)) setLastPreview(undefined)
      if (artworkPreview && removed.has(artworkPreview.id)) setArtworkPreview(undefined)
      if (backgroundPreview && remove.some(item => item.background.image?.revision === backgroundPreview.id)) setBackgroundPreview(undefined)
    } catch (error) {
      void notice.error(String(error))
    } finally {
      setBusy(undefined)
    }
  }

  async function importLayer(kind: 'background' | 'mask') {
    if (!selectedItem) return
    const { source, background, mask } = selectedItem
    setBusy('layer')
    try {
      const [path] = await service.selectFiles(kind)
      if (!path) return
      const layer = await service.importArtwork(path)
      if (kind === 'mask' && (layer.widthPx !== source.widthPx || layer.heightPx !== source.heightPx)) {
        await service.removeArtworks([layer.revision])
        throw new Error(`蒙版尺寸须为 ${source.widthPx} × ${source.heightPx} px`)
      }
      const previous = kind === 'mask' ? mask : background.image
      if (previous) await service.removeArtworks([previous.revision])
      update(source.revision, item => kind === 'mask'
        ? { ...item, mask: layer, settings: { ...item.settings, whiteInk: true, maskRevision: layer.revision } }
        : { ...item, background: { ...item.background, mode: 'image', image: layer } })
    } catch (error) {
      void notice.error(String(error))
    } finally {
      setBusy(undefined)
    }
  }

  async function removeMask() {
    if (!selectedItem?.mask) return
    setBusy('remove')
    try {
      await service.removeArtworks([selectedItem.mask.revision])
      update(selectedItem.source.revision, item => ({ ...item, mask: undefined, settings: { ...item.settings, maskRevision: undefined } }))
    } catch (error) {
      void notice.error(String(error))
    } finally {
      setBusy(undefined)
    }
  }

  const missingBackground = selectedItem?.background.mode === 'image' && !selectedItem.background.image
  const svgOutput = !validation && !missingBackground ? currentResult?.output : undefined
  const exportKinds: ExportKind[] = ['artwork']
  if (settings?.whiteInk && !validation) exportKinds.push('whiteInkBase', 'whiteInkContracted')

  const checkedItems = items.filter(item => item.checked)
  const blocked = checkedItems.find(item => settingsError(item.settings)
    || (item.background.mode === 'image' && !item.background.image))
  const failed = items.filter(item => item.sendError)
  const sending = busy === 'send'

  async function sendToSchematic() {
    if (!checkedItems.length || blocked || !onImportToSchematic || busy || schematicWorking) return
    setBusy('send')
    setProgress({ done: 0, total: checkedItems.length })
    const unconfirmed = new Map(checkedItems.map(item => [item.source.revision, item]))
    try {
      await onImportToSchematic({
        items: checkedItems.map(({ source, settings, background }) => artworkSvgRequest(source.revision, settings, background)),
        onResult: (id, error) => {
          update(id, item => ({ ...item, checked: Boolean(error), sendError: error }))
          setProgress(current => current && { ...current, done: current.done + 1 })
        },
        onCommitted: ids => {
          for (const id of ids) {
            const item = unconfirmed.get(id)
            if (!item) continue
            unconfirmed.delete(id)
            if (!item.handedOff) recordImageEditActivity(item.workScope, 'handedOff', Date.now())
            update(id, current => ({ ...current, handedOff: true }))
          }
        },
      })
    } catch (error) {
      void notice.error(error instanceof Error ? error.message : String(error))
    } finally {
      setProgress(undefined)
      setBusy(undefined)
    }
  }

  async function exportArtwork(kind: ExportKind) {
    if (!selectedItem || (kind === 'cutline' && !svgOutput)) return
    const { source, settings, background } = selectedItem
    setBusy('export')
    try {
      if (await service.exportArtwork(source.revision, settings, kind, source.fileName, background)) void notice.success('图稿已导出')
    } catch (error) {
      void notice.error(String(error))
    } finally {
      setBusy(undefined)
    }
  }

  const showInspector = Boolean(selectedItem) && tab !== 'canvas'

  return <ModulePage title="订单图片编辑"
    description={onImportToSchematic ? '支持点击导入或批量拖入图稿；点击缩略图编辑，勾选多张导入示意图。' : '支持点击导入或批量拖入图稿，自动巡边后可导出为 SVG。'}
    actions={<div className="order-image-actions">
      <Button type={selectedItem ? 'default' : 'primary'} icon={<FolderOpen size={16} />} loading={importing} disabled={!available || Boolean(busy)}
        onClick={() => { setPendingDropPaths(undefined); setImportModalOpen(true) }}>导入图稿</Button>
      <Space.Compact>
        <Button icon={<Download size={16} />} loading={busy === 'export'} disabled={!svgOutput || Boolean(busy)}
          onClick={() => void exportArtwork('cutline')}>导出 SVG</Button>
        <Dropdown menu={{ items: exportKinds.map(kind => ({ key: kind, label: exportLabel(kind), onClick: () => void exportArtwork(kind) })) }}
          trigger={['click']} disabled={!selectedItem || Boolean(busy)}>
          <Button aria-label="更多导出格式" title="导出图稿或白墨 PNG" icon={<ChevronDown size={15} />} />
        </Dropdown>
      </Space.Compact>
      {onImportToSchematic && <Button type="primary" icon={<ArrowRight size={16} />} iconPosition="end"
        loading={sending} disabled={!checkedItems.length || Boolean(blocked) || Boolean(busy) || schematicWorking}
        title={schematicWorking ? '示意图正在处理，请稍候' : '将勾选的图稿加入当前批次，未打开批次时自动新建'}
        onClick={() => void sendToSchematic()}>导入示意图{checkedItems.length ? `（${checkedItems.length}）` : ''}</Button>}
    </div>}
    notice={!available ? <Alert type="info" showIcon message="请在 PrintFlow Windows 桌面端打开图稿编辑器" />
      : !showInspector && (validation || currentResult?.error) ? <Alert type="error" showIcon message={validation || currentResult?.error}
        action={!validation && currentResult?.error && <Button size="small" onClick={() => { setResult(undefined); setRetry(value => value + 1) }}>重试</Button>} />
      : onImportToSchematic && blocked && blocked !== selectedItem ? <Alert type="warning" showIcon
        message={`「${blocked.source.fileName}」仍有未完成的设置，请完成编辑或取消勾选。`}
        action={<Button size="small" onClick={() => { setSelected(blocked.source.revision); setTab(settingsError(blocked.settings) ? (blocked.settings.mode === 'outline' ? 'canvas' : 'holes') : 'background') }}>查看</Button>} />
      : failed.length > 0 && !sending && <Alert type="error" showIcon
        message={`${failed.length} 张未导入，已保留勾选。${failed[0].source.fileName}：${failed[0].sendError}`} />}
    footer={selectedItem && <span>{selectedItem.source.fileName} · {selectedItem.source.widthPx} × {selectedItem.source.heightPx} px · {items.length} 张图稿</span>}
  >
    {noticeContext}
    <Modal
      title="选择导入加工类型"
      open={importModalOpen}
      onCancel={() => { setImportModalOpen(false); setPendingDropPaths(undefined) }}
      width={500}
      footer={<>
        <Button onClick={() => { setImportModalOpen(false); setPendingDropPaths(undefined) }}>取消</Button>
        <Button type="primary" icon={<FolderOpen size={15} />} onClick={() => void confirmImportModal(importMode)}>
          {pendingDropPaths?.length ? `确认导入（${pendingDropPaths.length} 张）` : '选择图稿文件'}
        </Button>
      </>}
    >
      <p className="order-image-import-hint">
        {pendingDropPaths?.length
          ? `已拖入 ${pendingDropPaths.length} 张图稿，请选择需要的加工类型：`
          : '请先选择本次导入图稿需要的加工类型（也可直接将文件拖入此窗口）：'}
      </p>
      <div className="order-image-import-modes" role="radiogroup" aria-label="导入加工类型">
        {importModeCards.map(card => {
          const activeCard = importMode === card.value
          return (
            <button
              key={card.value}
              type="button"
              role="radio"
              aria-label={card.title}
              aria-checked={activeCard}
              className={`order-image-import-card${activeCard ? ' is-selected' : ''}`}
              onClick={() => setImportMode(card.value)}
              onDoubleClick={() => void confirmImportModal(card.value)}
            >
              <span className="order-image-import-card-icon">{card.icon}</span>
              <span className="order-image-import-card-title">{card.title}</span>
              <span className="order-image-import-card-desc">{card.desc}</span>
            </button>
          )
        })}
      </div>
    </Modal>
    <div
      ref={workspaceRef}
      className={`order-image-workspace${showInspector ? '' : ' is-full-canvas'}`}
      inert={sending}
      onDragOver={event => {
        if (!available || Boolean(busy)) return
        if (event.dataTransfer?.types?.includes('Files')) {
          event.preventDefault()
          event.dataTransfer.dropEffect = 'copy'
          if (!isTauri()) setDropActive(true)
        }
      }}
      onDragLeave={event => {
        if (!isTauri() && !event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDropActive(false)
        }
      }}
      onDrop={event => {
        if (!available || Boolean(busy)) return
        if (event.dataTransfer?.files?.length) {
          event.preventDefault()
          setDropActive(false)
          if (!isTauri()) {
            const paths = Array.from(event.dataTransfer.files)
              .map(file => (file as File & { path?: string }).path || file.name)
              .filter(Boolean)
            handleDroppedPaths(paths)
          }
        }
      }}
    >
      <section className="order-image-preview" aria-label="图稿预览">
        <div className="order-image-preview-tabs">
          <Segmented options={tabs} value={tab} onChange={nextTab => {
            setTab(nextTab)
            if (nextTab !== 'canvas') setContourTool('view')
          }} />
          <div className="order-image-mode-controls">
            <span className="order-image-status" role="status">
              {progress ? `已处理 ${progress.done} / ${progress.total}`
                : missingBackground ? '请在「背景」中导入图片'
                : selectedItem && !currentResult && !validation ? (sizeChanged ? '图稿尺寸已更新，正在重新巡边…' : '正在更新预览…')
                : svgOutput ? `预览约 ${Number(svgOutput.viewBox[2].toFixed(2))} × ${Number(svgOutput.viewBox[3].toFixed(2))} mm` : ''}
            </span>
            {selectedItem && <label>当前图
              <Select<ProcessMode> id={`${modeControlId}-artwork`} size="small" virtual={false} aria-label="当前图加工方式" value={attachmentOptions.mode}
                options={processingModes} disabled={Boolean(busy)} onChange={changeArtworkMode} />
            </label>}
          </div>
        </div>
        <ImageEditCanvas key={selected ?? 'empty'} tab={tab}
          artworkUrl={selectedItem && (artworkPreview?.id === selected ? artworkPreview?.url : selectedItem.source.thumbnailDataUrl)}
          backgroundUrl={backgroundPreview?.id === backgroundId ? backgroundPreview?.url : selectedItem?.background.image?.thumbnailDataUrl}
          options={tab === 'holes' ? attachmentOptions : settings ?? emptyOptions}
          background={sizeChanged ? initialBackground : selectedItem?.background ?? initialBackground} output={output}
          dropActive={dropActive}
          canUndoAttachment={Boolean(selectedItem?.attachmentUndo.length)}
          onUndoAttachment={undoAttachment}
          holeHandles={holeHandles}
          selectedHoleId={activeHoleId}
          positionHole={(holeId, point) => {
            if (attachmentOptions.mode === 'standee') return attachment.position(attachmentOptions, point)
            const hole = roundHoles.find(h => h.id === holeId) ?? roundHoles[0]
            return hole ? attachment.positionRoundHole(hole, point) : attachment.position(attachmentOptions, point)
          }}
          onSelectHole={holeId => {
            if (holeId) setSelectedHoleId(holeId)
          }}
          onHoleMove={(holeId, position) => {
            if (attachmentOptions.mode === 'roundHole') {
              setSelectedHoleId(holeId)
              updateRoundHole(holeId, position)
            } else {
              updateAttachment({ position })
            }
          }}
          onBackgroundMove={point => { if (selected !== undefined) update(selected, item => ({ ...item, background: { ...item.background, ...point } })) }}
          onArtworkMove={point => { if (selected !== undefined) updateOptions(selected, { imageOffsetXMm: point.x, imageOffsetYMm: point.y }) }}
          contourTool={contourTool}
          onContourToolChange={setContourTool}
          brushRadiusMm={brushRadiusMm}
          onBrushRadiusChange={setBrushRadiusMm}
          editableContour={editableContour}
          safeBaseContour={safeBaseContour}
          roundHoles={roundHoles}
          standeePosition={standeePosition}
          contourSyncing={Boolean(settings?.customOutline && !currentResult && !validation)}
          hasCustomOutline={Boolean(settings?.customOutline)}
          canUndoContour={Boolean(selectedItem?.contourUndo.length)}
          canRedoContour={Boolean(selectedItem?.contourRedo.length)}
          onContourCommit={contour => commitContour(contour)}
          onGlobalSmoothContour={globalSmoothContour}
          onUndoContour={undoContour}
          onRedoContour={redoContour}
          onResetContour={() => commitContour(undefined)}
          onOptions={change => { if (selected !== undefined) updateOptions(selected, change) }}
        />
        {items.length > 0 && <div className="order-image-filmstrip">
          {onImportToSchematic && <Checkbox checked={checkedItems.length === items.length}
            indeterminate={checkedItems.length > 0 && checkedItems.length < items.length}
            disabled={Boolean(busy)} onChange={event => {
              const checked = event.target.checked
              setItems(current => current.map(item => ({ ...item, checked })))
            }}>全选</Checkbox>}
          <div className="order-image-thumbnails" aria-label="已上传图稿">
            {items.map(item => <div key={item.source.revision} className="order-image-thumb">
              <button type="button" className="order-image-thumb-select" title={item.source.fileName}
                aria-label={`打开 ${item.source.fileName}`} aria-pressed={item.source.revision === selected} onClick={() => {
                  if (item.source.revision !== selected) {
                    setResult(undefined)
                    setSelected(item.source.revision)
                    setSelectedHoleId(undefined)
                  }
                }}>
                <img src={item.source.thumbnailDataUrl} alt="" loading="lazy" draggable={false} />
              </button>
              {onImportToSchematic && <Checkbox className="order-image-thumb-check" aria-label={`选择 ${item.source.fileName}`}
                checked={item.checked} disabled={Boolean(busy)}
                onChange={() => update(item.source.revision, current => ({ ...current, checked: !current.checked }))} />}
              {item.sendError && <span className="order-image-thumb-error" title={item.sendError}>失败</span>}
              <button type="button" className="order-image-thumb-remove" aria-label={`移除 ${item.source.fileName}`} disabled={Boolean(busy)} onClick={() => void removeItems([item])}><X size={12} /></button>
            </div>)}
          </div>
          <Popconfirm title="清空所有已导入图稿？" description="会清除本次编辑的设置和预览。" okText="清空" cancelText="取消" onConfirm={() => void removeItems(items)} disabled={Boolean(busy)}>
            <Button type="text" size="small" disabled={Boolean(busy)}>清空全部</Button>
          </Popconfirm>
        </div>}
      </section>
      {showInspector && selectedItem && <section className="order-image-settings" aria-label="加工设置">
        <ImageEditInspector tab={tab} options={tab === 'holes' ? attachmentOptions : selectedItem.settings} background={selectedItem.background} mask={selectedItem.mask}
          busy={Boolean(busy)}
          roundHoles={roundHoles}
          selectedHoleId={activeHoleId}
          onSelectHole={setSelectedHoleId}
          onRoundPreset={applyRoundPreset}
          onAddHole={addRoundHole}
          onRemoveHole={removeRoundHole}
          onUpdateHole={updateRoundHole}
          onPlaceHole={placeRoundHole}
          canUndoAttachment={Boolean(selectedItem.attachmentUndo.length)}
          onUndoAttachment={undoAttachment}
          onOptions={change => updateOptions(selectedItem.source.revision, change)}
          onBackground={change => update(selectedItem.source.revision, item => ({ ...item, background: { ...item.background, ...change } }))}
          onImportLayer={kind => void importLayer(kind)} onRemoveMask={() => void removeMask()}
          contourTool={contourTool}
          onContourToolChange={setContourTool}
          brushRadiusMm={brushRadiusMm}
          onBrushRadiusChange={setBrushRadiusMm}
          canEditContour={Boolean(editableContour?.length)}
          hasCustomOutline={Boolean(selectedItem.settings.customOutline)}
          contourNodes={contourNodes}
          canUndoContour={selectedItem.contourUndo.length > 0}
          canRedoContour={selectedItem.contourRedo.length > 0}
          onGlobalSmoothContour={globalSmoothContour}
          onUndoContour={undoContour}
          onRedoContour={redoContour}
          onResetContour={() => commitContour(undefined)}
        />
        {(validation || currentResult?.error) && <Alert type="error" showIcon message={validation || currentResult?.error}
          action={!validation && currentResult?.error && <Button size="small" onClick={() => { setResult(undefined); setRetry(value => value + 1) }}>重试</Button>} />}
      </section>}
    </div>
  </ModulePage>
}

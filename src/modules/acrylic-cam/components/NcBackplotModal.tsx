import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent as ReactDragEvent,
  type UIEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { Stage, Layer, Line, Circle, Text } from 'react-konva'
import type Konva from 'konva'
import {
  ChevronLeft,
  ChevronRight,
  Crosshair,
  FileCode2,
  FileUp,
  Layers,
  Maximize2,
  Minus,
  Pause,
  Play,
  Plus,
  SkipBack,
  SkipForward,
  Trash2,
  X,
} from 'lucide-react'
import { isTauri } from '@tauri-apps/api/core'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import {
  parseGcodeForBackplot,
  type BackplotSegment,
  type GeneratedNcFile,
  type ParsedNcBackplot,
  type Point2D,
} from '../cam'
import { openCamTextFileInTauri, readCamTextFileFromPath } from '../camFileService'

type Props = {
  open: boolean
  currentGeneratedFiles: GeneratedNcFile[]
  onClose: () => void
}

const ROW_HEIGHT = 21

const TOOL_COLORS: Record<number, string> = {
  1: '#ef4444',
  2: '#38bdf8',
  3: '#22c55e',
  4: '#a855f7',
  5: '#f97316',
}

function getToolColor(toolNum: number): string {
  return TOOL_COLORS[toolNum] ?? '#eab308'
}

function classifyCodeLine(text: string): string {
  const t = text.trim()
  if (t.startsWith('(') || t === '%') return 'c'
  if (/(^|\s)(G00|G0|G43|G28)\b/.test(text)) return 'g0'
  if (/(^|\s)(G02|G03|G2|G3)\b/.test(text)) return 'arc'
  if (/(^|\s)(T\d+|M0?6|M0?3|M0?5|M0?0|M0?1|M30)\b/.test(text)) return 'tm'
  return ''
}

function buildInitialBackplot(files: GeneratedNcFile[]): ParsedNcBackplot | null {
  if (files.length === 0) return null
  const combinedText = files.map((f) => f.content).join('\n')
  const name = files.length === 1 ? files[0].filename : 'AcrylicCAM_AllOps.nc'
  return parseGcodeForBackplot(combinedText, name)
}

export default function NcBackplotModal({ open, currentGeneratedFiles, onClose }: Props) {
  if (!open) return null
  return <NcBackplotDialog currentGeneratedFiles={currentGeneratedFiles} onClose={onClose} />
}

function NcBackplotDialog({
  currentGeneratedFiles,
  onClose,
}: Omit<Props, 'open'>) {
  const mainFileInputRef = useRef<HTMLInputElement | null>(null)
  const overlayFileInputRef = useRef<HTMLInputElement | null>(null)
  const canvasWrapRef = useRef<HTMLDivElement | null>(null)
  const codeScrollRef = useRef<HTMLDivElement | null>(null)
  const stageRef = useRef<Konva.Stage | null>(null)
  const dragDepthRef = useRef(0)

  const [primaryNc, setPrimaryNc] = useState<ParsedNcBackplot | null>(() =>
    buildInitialBackplot(currentGeneratedFiles)
  )
  const [overlayNc, setOverlayNc] = useState<ParsedNcBackplot | null>(null)
  const [showOverlay, setShowOverlay] = useState(true)
  const [showRapids, setShowRapids] = useState(true)
  const [hiddenTools, setHiddenTools] = useState<Set<number>>(() => new Set())

  const [stageW, setStageW] = useState(900)
  const [stageH, setStageH] = useState(640)
  const [zoom, setZoom] = useState(2.5)
  const [stageX, setStageX] = useState(120)
  const [stageY, setStageY] = useState(540)
  const [cursorWorld, setCursorWorld] = useState<Point2D | null>(null)
  const [isDraggingOver, setIsDraggingOver] = useState(false)

  const [playing, setPlaying] = useState(false)
  const [speed, setSpeed] = useState(20)
  const [simDist, setSimDist] = useState(() => primaryNc?.totalSimDist ?? 0)
  const rafRef = useRef<number | null>(null)
  const lastTsRef = useRef(0)
  const speedRef = useRef(speed)
  speedRef.current = speed

  const [codeScrollTop, setCodeScrollTop] = useState(0)
  const [codeViewportH, setCodeViewportH] = useState(600)

  const stageSizeRef = useRef({ w: 900, h: 640 })
  stageSizeRef.current = { w: stageW, h: stageH }
  const primaryNcRef = useRef(primaryNc)
  primaryNcRef.current = primaryNc
  const overlayNcRef = useRef(overlayNc)
  overlayNcRef.current = overlayNc

  const inverseScale = 1 / Math.max(zoom, 0.15)

  const pausePlayback = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    setPlaying(false)
  }, [])

  const scrollToLine = useCallback((lineNumber: number) => {
    const el = codeScrollRef.current
    if (!el) return
    const targetTop = (lineNumber - 1) * ROW_HEIGHT
    const viewTop = el.scrollTop
    const viewBottom = viewTop + el.clientHeight
    if (targetTop < viewTop + 40 || targetTop > viewBottom - 60) {
      el.scrollTop = Math.max(0, targetTop - el.clientHeight * 0.35)
      setCodeScrollTop(el.scrollTop)
    }
  }, [])

  const fitToView = useCallback(
    (ncOverride?: ParsedNcBackplot | null, wOverride?: number, hOverride?: number) => {
      const targetNc =
        ncOverride !== undefined ? ncOverride : primaryNcRef.current ?? overlayNcRef.current
      const bbox = targetNc?.bbox
      const w = wOverride ?? stageSizeRef.current.w
      const h = hOverride ?? stageSizeRef.current.h
      if (!bbox || (bbox.width < 1e-3 && bbox.height < 1e-3)) {
        setZoom(3)
        setStageX(w * 0.2)
        setStageY(h * 0.8)
        return
      }
      const margin = Math.max(10, Math.max(bbox.width, bbox.height) * 0.08)
      const contentW = bbox.width + margin * 2
      const contentH = bbox.height + margin * 2
      const padPx = 48

      const nextZoom = Math.max(
        0.4,
        Math.min(60, Math.min((w - padPx * 2) / contentW, (h - padPx * 2) / contentH))
      )
      const cx = (bbox.minX + bbox.maxX) * 0.5
      const cy = (bbox.minY + bbox.maxY) * 0.5

      setZoom(nextZoom)
      setStageX(w * 0.5 - cx * nextZoom)
      setStageY(h * 0.5 + cy * nextZoom)
    },
    []
  )

  const loadCurrentGeneratedAsPrimary = useCallback(() => {
    if (currentGeneratedFiles.length === 0) return
    const combinedText = currentGeneratedFiles.map((f) => f.content).join('\n')
    const name =
      currentGeneratedFiles.length === 1
        ? currentGeneratedFiles[0].filename
        : 'AcrylicCAM_AllOps.nc'
    pausePlayback()
    setHiddenTools(new Set())
    const parsed = parseGcodeForBackplot(combinedText, name)
    setPrimaryNc(parsed)
    setSimDist(parsed.totalSimDist)
    window.requestAnimationFrame(() => {
      const r = canvasWrapRef.current?.getBoundingClientRect()
      fitToView(parsed, r && r.width > 0 ? Math.floor(r.width) : undefined, r && r.height > 0 ? Math.floor(r.height) : undefined)
      scrollToLine(1)
    })
  }, [currentGeneratedFiles, pausePlayback, fitToView, scrollToLine])

  const loadCurrentGeneratedAsOverlay = () => {
    if (currentGeneratedFiles.length === 0) return
    const combinedText = currentGeneratedFiles.map((f) => f.content).join('\n')
    const name =
      currentGeneratedFiles.length === 1
        ? currentGeneratedFiles[0].filename
        : 'AcrylicCAM_AllOps.nc'
    setOverlayNc(parseGcodeForBackplot(combinedText, name))
    setShowOverlay(true)
  }

  const applyPrimaryText = useCallback(
    (name: string, text: string) => {
      pausePlayback()
      setHiddenTools(new Set())
      const parsed = parseGcodeForBackplot(text, name)
      setPrimaryNc(parsed)
      setSimDist(parsed.totalSimDist)
      window.requestAnimationFrame(() => {
        const r = canvasWrapRef.current?.getBoundingClientRect()
        fitToView(
          parsed,
          r && r.width > 0 ? Math.floor(r.width) : undefined,
          r && r.height > 0 ? Math.floor(r.height) : undefined
        )
        scrollToLine(1)
      })
    },
    [pausePlayback, fitToView, scrollToLine]
  )

  const loadPrimaryFile = async (file: File) => {
    const text = await file.text()
    applyPrimaryText(file.name, text)
  }

  const loadOverlayFile = async (file: File) => {
    const text = await file.text()
    setOverlayNc(parseGcodeForBackplot(text, file.name))
    setShowOverlay(true)
  }

  const pickPrimaryNc = async () => {
    if (isTauri()) {
      try {
        const opened = await openCamTextFileInTauri({
          title: '导入外部 NC 程序',
          filters: [{ name: 'CNC 程序', extensions: ['nc', 'tap', 'gcode', 'txt'] }],
        })
        if (opened) applyPrimaryText(opened.fileName, opened.text)
      } catch {
        // Ignore read/cancel errors cleanly
      }
      return
    }
    mainFileInputRef.current?.click()
  }

  const pickOverlayNc = async () => {
    if (isTauri()) {
      try {
        const opened = await openCamTextFileInTauri({
          title: '叠加外部 NC 程序对比',
          filters: [{ name: 'CNC 程序', extensions: ['nc', 'tap', 'gcode', 'txt'] }],
        })
        if (opened) {
          setOverlayNc(parseGcodeForBackplot(opened.text, opened.fileName))
          setShowOverlay(true)
        }
      } catch {
        // Ignore read/cancel errors cleanly
      }
      return
    }
    overlayFileInputRef.current?.click()
  }

  useEffect(() => {
    if (!isTauri()) return
    let disposed = false
    let unlisten = () => {}
    void getCurrentWebview()
      .onDragDropEvent(({ payload }) => {
        if (disposed || payload.type !== 'drop') return
        const ncPath = payload.paths.find((p) => /\.(nc|tap|gcode|txt)$/i.test(p))
        if (!ncPath) return
        void readCamTextFileFromPath(ncPath)
          .then((opened) => {
            if (!disposed) applyPrimaryText(opened.fileName, opened.text)
          })
          .catch(() => {})
      })
      .then((stop) => {
        if (disposed) stop()
        else unlisten = stop
      })
      .catch(() => {})
    return () => {
      disposed = true
      unlisten()
    }
  }, [applyPrimaryText])

  // Observe container size & fit initial view when dialog mounts
  useEffect(() => {
    const updateSizes = () => {
      if (canvasWrapRef.current) {
        const r = canvasWrapRef.current.getBoundingClientRect()
        if (r.width > 0 && r.height > 0) {
          setStageW(Math.floor(r.width))
          setStageH(Math.floor(r.height))
        }
      }
      if (codeScrollRef.current) {
        const r = codeScrollRef.current.getBoundingClientRect()
        if (r.height > 0) setCodeViewportH(Math.floor(r.height))
      }
    }

    const frameId = window.requestAnimationFrame(() => {
      updateSizes()
      const r = canvasWrapRef.current?.getBoundingClientRect()
      fitToView(
        primaryNcRef.current,
        r && r.width > 0 ? Math.floor(r.width) : undefined,
        r && r.height > 0 ? Math.floor(r.height) : undefined
      )
    })

    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined' && canvasWrapRef.current) {
      observer = new ResizeObserver(() => updateSizes())
      observer.observe(canvasWrapRef.current)
    }
    return () => {
      window.cancelAnimationFrame(frameId)
      observer?.disconnect()
    }
  }, [fitToView])

  // Playback animation loop
  useEffect(() => {
    if (!playing || !primaryNc) return
    lastTsRef.current = 0
    const total = primaryNc.totalSimDist
    const tick = (ts: number) => {
      if (lastTsRef.current === 0) lastTsRef.current = ts
      const dt = Math.min(0.1, (ts - lastTsRef.current) / 1000)
      lastTsRef.current = ts
      setSimDist((prev) => {
        const next = Math.min(total, prev + dt * 50 * speedRef.current)
        if (next >= total) {
          pausePlayback()
        }
        return next
      })
      rafRef.current = requestAnimationFrame(tick)
    }
    rafRef.current = requestAnimationFrame(tick)
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
    }
  }, [playing, primaryNc, pausePlayback])

  const gridLines = useMemo(() => {
    const z = Math.max(zoom, 0.15)
    const minWorldX = -stageX / z
    const maxWorldX = (stageW - stageX) / z
    const maxWorldY = stageY / z
    const minWorldY = -(stageH - stageY) / z

    const targetPx = 56
    const rawStep = targetPx / z
    const niceSteps = [0.5, 1, 2, 5, 10, 20, 25, 50, 100, 200]
    const step = niceSteps.find((s) => s >= rawStep) ?? 200
    const majorStep = step * 5

    const startX = Math.floor(minWorldX / step) * step
    const endX = Math.ceil(maxWorldX / step) * step
    const startY = Math.floor(minWorldY / step) * step
    const endY = Math.ceil(maxWorldY / step) * step

    const minor: number[][] = []
    const major: number[][] = []

    let count = 0
    for (let x = startX; x <= endX + 1e-6 && count < 140; x += step, count++) {
      if (Math.abs(x) < 1e-4) continue
      const line = [x, -minWorldY, x, -maxWorldY]
      const isMajor = Math.abs(Math.round(x / majorStep) * majorStep - x) < 1e-3
      if (isMajor) major.push(line)
      else minor.push(line)
    }

    count = 0
    for (let y = startY; y <= endY + 1e-6 && count < 140; y += step, count++) {
      if (Math.abs(y) < 1e-4) continue
      const line = [minWorldX, -y, maxWorldX, -y]
      const isMajor = Math.abs(Math.round(y / majorStep) * majorStep - y) < 1e-3
      if (isMajor) major.push(line)
      else minor.push(line)
    }

    return { minor, major, step, minWorldX, maxWorldX, minWorldY, maxWorldY }
  }, [zoom, stageX, stageY, stageW, stageH])

  const primaryStaticStrokes = useMemo(() => {
    if (!primaryNc) {
      return {
        cuts: [] as { key: string; points: number[]; toolNumber: number }[],
        rapids: [] as { key: string; points: number[] }[],
      }
    }
    const cuts: { key: string; points: number[]; toolNumber: number }[] = []
    const rapids: { key: string; points: number[] }[] = []
    let activeStroke: { key: string; points: number[]; toolNumber: number } | null = null
    let lastStrokeId = -999

    for (let i = 0; i < primaryNc.segments.length; i++) {
      const s = primaryNc.segments[i]
      if (hiddenTools.has(s.toolNumber)) continue

      if (s.isCut) {
        if (s.strokeId !== lastStrokeId || !activeStroke) {
          activeStroke = {
            key: `sc-${s.strokeId}`,
            points: [s.x0, -s.y0, s.x1, -s.y1],
            toolNumber: s.toolNumber,
          }
          cuts.push(activeStroke)
          lastStrokeId = s.strokeId
        } else {
          activeStroke.points.push(s.x1, -s.y1)
        }
      } else if (showRapids && Math.hypot(s.x1 - s.x0, s.y1 - s.y0) > 1e-3) {
        rapids.push({ key: `sr-${i}`, points: [s.x0, -s.y0, s.x1, -s.y1] })
      }
    }
    return { cuts, rapids }
  }, [primaryNc, hiddenTools, showRapids])

  const overlayStaticStrokes = useMemo(() => {
    if (!overlayNc || !showOverlay) return [] as { key: string; points: number[] }[]
    const cuts: { key: string; points: number[] }[] = []
    let activeStroke: { key: string; points: number[] } | null = null
    let lastStrokeId = -999

    for (let i = 0; i < overlayNc.segments.length; i++) {
      const s = overlayNc.segments[i]
      if (!s.isCut || hiddenTools.has(s.toolNumber)) continue
      if (s.strokeId !== lastStrokeId || !activeStroke) {
        activeStroke = { key: `ov-${s.strokeId}`, points: [s.x0, -s.y0, s.x1, -s.y1] }
        cuts.push(activeStroke)
        lastStrokeId = s.strokeId
      } else {
        activeStroke.points.push(s.x1, -s.y1)
      }
    }
    return cuts
  }, [overlayNc, showOverlay, hiddenTools])

  const activeFrame = useMemo(() => {
    if (!primaryNc || primaryNc.segments.length === 0 || primaryNc.totalSimDist <= 0) return null
    const target = Math.max(0, Math.min(primaryNc.totalSimDist, simDist))
    const segs = primaryNc.segments

    let lo = 0
    let hi = segs.length - 1
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (segs[mid].distEnd < target) lo = mid + 1
      else hi = mid
    }

    const seg: BackplotSegment = segs[lo]
    const len = Math.max(1e-6, seg.distEnd - seg.distStart)
    const t = Math.max(0, Math.min(1, (target - seg.distStart) / len))

    const curX = seg.x0 + (seg.x1 - seg.x0) * t
    const curY = seg.y0 + (seg.y1 - seg.y0) * t
    const curZ = seg.z0 + (seg.z1 - seg.z0) * t

    const executedCuts: { key: string; points: number[]; toolNumber: number }[] = []
    let current: { key: string; points: number[]; toolNumber: number } | null = null
    let lastStrokeId = -999

    for (let i = 0; i <= lo; i++) {
      const s = segs[i]
      if (!s.isCut || hiddenTools.has(s.toolNumber)) continue
      const ex = i === lo ? curX : s.x1
      const ey = i === lo ? curY : s.y1
      if (s.strokeId !== lastStrokeId || !current) {
        current = {
          key: `ex-${s.strokeId}`,
          points: [s.x0, -s.y0, ex, -ey],
          toolNumber: s.toolNumber,
        }
        executedCuts.push(current)
        lastStrokeId = s.strokeId
      } else {
        current.points.push(ex, -ey)
      }
    }

    const activeRapidLine =
      seg.kind === 'rapid' && !hiddenTools.has(seg.toolNumber)
        ? [seg.x0, -seg.y0, curX, -curY]
        : null

    const modeLabel: Record<BackplotSegment['kind'], string> = {
      rapid: 'G0 快速定位',
      linear: 'G1 直线切削',
      'arc-cw': 'G2 顺圆弧',
      'arc-ccw': 'G3 逆圆弧',
    }

    return {
      segIndex: lo,
      lineNumber: seg.lineNumber,
      toolNumber: seg.toolNumber,
      kind: seg.kind,
      modeLabel: modeLabel[seg.kind],
      curX,
      curY,
      curZ,
      feed: seg.feed,
      spindle: seg.spindle,
      progressPct: (target / primaryNc.totalSimDist) * 100,
      executedCuts,
      activeRapidLine,
    }
  }, [primaryNc, simDist, hiddenTools])

  useEffect(() => {
    if (playing && activeFrame?.lineNumber) {
      scrollToLine(activeFrame.lineNumber)
    }
  }, [playing, activeFrame?.lineNumber, scrollToLine])

  const virtualCodeWindow = useMemo(() => {
    const lines = primaryNc?.rawLines ?? []
    const total = lines.length
    const visibleCount = Math.ceil(codeViewportH / ROW_HEIGHT) + 12
    const start = Math.max(0, Math.floor(codeScrollTop / ROW_HEIGHT) - 6)
    const end = Math.min(total, start + visibleCount)

    const items: { lineNumber: number; text: string }[] = []
    for (let i = start; i < end; i++) {
      items.push({ lineNumber: i + 1, text: lines[i] })
    }
    return {
      totalHeight: total * ROW_HEIGHT,
      offsetY: start * ROW_HEIGHT,
      items,
    }
  }, [primaryNc, codeViewportH, codeScrollTop])

  const togglePlay = useCallback(() => {
    if (!primaryNc || primaryNc.totalSimDist <= 0) return
    if (playing) {
      pausePlayback()
    } else {
      if (simDist >= primaryNc.totalSimDist - 0.01) {
        setSimDist(0)
      }
      setPlaying(true)
    }
  }, [primaryNc, playing, simDist, pausePlayback])

  const stepLine = useCallback(
    (delta: number) => {
      if (!primaryNc || !activeFrame) return
      pausePlayback()
      const curLine = activeFrame.lineNumber
      const segs = primaryNc.segments
      let idx = activeFrame.segIndex

      if (delta > 0) {
        while (idx < segs.length - 1 && segs[idx].lineNumber <= curLine) idx++
        const targetLine = segs[idx].lineNumber
        while (idx < segs.length - 1 && segs[idx + 1].lineNumber === targetLine) idx++
      } else {
        while (idx > 0 && segs[idx].lineNumber >= curLine) idx--
      }
      setSimDist(segs[idx].distEnd)
      scrollToLine(segs[idx].lineNumber)
    },
    [primaryNc, activeFrame, pausePlayback, scrollToLine]
  )

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Space' && (e.target as HTMLElement)?.tagName !== 'INPUT') {
        e.preventDefault()
        togglePlay()
      } else if (e.key === 'ArrowDown') {
        e.preventDefault()
        stepLine(1)
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        stepLine(-1)
      } else if (e.key === 'Escape') {
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [togglePlay, stepLine, onClose])

  const jumpToLine = (lineNumber: number) => {
    if (!primaryNc || primaryNc.segments.length === 0) return
    pausePlayback()
    let segIdx = primaryNc.lineToSegIndex[lineNumber]
    if (segIdx === undefined) {
      for (let l = lineNumber; l <= primaryNc.rawLines.length; l++) {
        if (primaryNc.lineToSegIndex[l] !== undefined) {
          segIdx = primaryNc.lineToSegIndex[l]
          break
        }
      }
    }
    if (segIdx === undefined) segIdx = primaryNc.segments.length - 1
    setSimDist(primaryNc.segments[segIdx].distEnd)
  }

  const jumpToStart = () => {
    pausePlayback()
    setSimDist(0)
    scrollToLine(1)
  }

  const jumpToEnd = () => {
    if (!primaryNc) return
    pausePlayback()
    setSimDist(primaryNc.totalSimDist)
    if (primaryNc.segments.length > 0) {
      scrollToLine(primaryNc.segments[primaryNc.segments.length - 1].lineNumber)
    }
  }

  const cycleSpeed = () => {
    const list = [1, 5, 20, 80]
    const idx = list.indexOf(speed)
    setSpeed(list[(idx + 1) % list.length])
  }

  const toggleToolVisibility = (toolNum: number) => {
    setHiddenTools((prev) => {
      const next = new Set(prev)
      if (next.has(toolNum)) next.delete(toolNum)
      else next.add(toolNum)
      return next
    })
  }

  const zoomByFactor = (factor: number, pointer?: { x: number; y: number }) => {
    const oldScale = zoom
    const newScale = Math.max(0.25, Math.min(120, oldScale * factor))
    const px = pointer?.x ?? stageW * 0.5
    const py = pointer?.y ?? stageH * 0.5
    const worldPt = { x: (px - stageX) / oldScale, y: (py - stageY) / oldScale }
    setZoom(newScale)
    setStageX(px - worldPt.x * newScale)
    setStageY(py - worldPt.y * newScale)
  }

  const handleWheel = (e: Konva.KonvaEventObject<WheelEvent>) => {
    e.evt.preventDefault()
    const pointer = stageRef.current?.getPointerPosition()
    zoomByFactor(e.evt.deltaY < 0 ? 1.15 : 1 / 1.15, pointer ?? undefined)
  }

  const handleDragMove = (e: Konva.KonvaEventObject<DragEvent>) => {
    const stage = e.target.getStage()
    if (!stage || e.target !== stage) return
    setStageX(stage.x())
    setStageY(stage.y())
  }

  const handleMouseMove = () => {
    const pointer = stageRef.current?.getPointerPosition()
    if (!pointer) return
    setCursorWorld({
      x: (pointer.x - stageX) / zoom,
      y: -(pointer.y - stageY) / zoom,
    })
  }

  const onMainFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0]
    if (f) void loadPrimaryFile(f)
    e.target.value = ''
  }

  const onOverlayFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0]
    if (f) void loadOverlayFile(f)
    e.target.value = ''
  }

  const onDragEnter = (e: ReactDragEvent<HTMLDivElement>) => {
    e.preventDefault()
    dragDepthRef.current += 1
    setIsDraggingOver(true)
  }

  const onDragOver = (e: ReactDragEvent<HTMLDivElement>) => {
    e.preventDefault()
  }

  const onDragLeave = (e: ReactDragEvent<HTMLDivElement>) => {
    e.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setIsDraggingOver(false)
  }

  const onDrop = (e: ReactDragEvent<HTMLDivElement>) => {
    e.preventDefault()
    dragDepthRef.current = 0
    setIsDraggingOver(false)
    const f = e.dataTransfer?.files?.[0]
    if (f) void loadPrimaryFile(f)
  }

  return createPortal(
    <div
      className="acam-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="NC 刀路反绘仿真"
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <div className="acam-cimco-shell">
        <header className="acam-cimco-header">
          <div className="acam-cimco-header-left">
            <FileCode2 size={18} className="acam-brand-ic" />
            <h2>NC 刀路反绘仿真</h2>
            {primaryNc && (
              <span className="acam-file-pill acam-mono">
                主程序：{primaryNc.fileName} ({primaryNc.rawLines.length} 行)
              </span>
            )}
          </div>

          <div className="acam-cimco-header-actions">
            <input
              ref={mainFileInputRef}
              type="file"
              accept=".nc,.NC,.tap,.gcode,.txt"
              className="acam-hidden"
              onChange={onMainFileChange}
            />
            <input
              ref={overlayFileInputRef}
              type="file"
              accept=".nc,.NC,.tap,.gcode,.txt"
              className="acam-hidden"
              onChange={onOverlayFileChange}
            />

            <button
              type="button"
              className="acam-hdr-btn primary"
              onClick={() => void pickPrimaryNc()}
            >
              <FileUp size={14} />
              <span>导入外部 .NC</span>
            </button>

            <button
              type="button"
              className="acam-hdr-btn"
              disabled={currentGeneratedFiles.length === 0}
              onClick={loadCurrentGeneratedAsPrimary}
            >
              <span>载入当前生成 NC</span>
            </button>

            <div className="acam-hdr-sep" />

            <button
              type="button"
              className="acam-hdr-btn overlay-btn"
              disabled={currentGeneratedFiles.length === 0}
              title="将 AcrylicCAM 当前生成的 NC 叠加到画布上，与导入的原版 NC 叠图对比"
              onClick={loadCurrentGeneratedAsOverlay}
            >
              <Layers size={14} />
              <span>叠加对比当前 NC</span>
            </button>

            <button
              type="button"
              className="acam-hdr-btn"
              title="导入第二个外部 .NC 文件进行叠图对比"
              onClick={() => void pickOverlayNc()}
            >
              <span>叠加外部 .NC</span>
            </button>

            {overlayNc && (
              <button
                type="button"
                className="acam-hdr-btn danger"
                title="清除叠加层"
                onClick={() => setOverlayNc(null)}
              >
                <Trash2 size={14} />
              </button>
            )}

            <button
              type="button"
              className="acam-modal-close dark"
              aria-label="关闭"
              onClick={onClose}
            >
              <X size={18} />
            </button>
          </div>
        </header>

        <div className="acam-cimco-body">
          {/* Left Pane: Virtualized G-Code Editor */}
          <aside className="acam-code-pane">
            <div className="acam-pane-subbar">G 代码列表（点击任意行定位刀具 · ↑↓ 单步）</div>

            <div
              ref={codeScrollRef}
              className="acam-code-scroll acam-mono"
              onScroll={(e: UIEvent<HTMLDivElement>) => setCodeScrollTop(e.currentTarget.scrollTop)}
            >
              <div
                className="acam-virtual-spacer"
                style={{ height: `${virtualCodeWindow.totalHeight}px` }}
              >
                <div
                  className="acam-virtual-rows"
                  style={{ transform: `translateY(${virtualCodeWindow.offsetY}px)` }}
                >
                  {virtualCodeWindow.items.map((row) => (
                    <div
                      key={row.lineNumber}
                      className={`acam-code-line${
                        activeFrame?.lineNumber === row.lineNumber ? ' active' : ''
                      }`}
                      onClick={() => jumpToLine(row.lineNumber)}
                    >
                      <span className="acam-ln">{row.lineNumber}</span>
                      <span className={`acam-lt ${classifyCodeLine(row.text)}`}>{row.text}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {primaryNc && primaryNc.tools.length > 0 && (
              <div className="acam-tools-footer">
                <div className="acam-tools-title">刀具统计（点击显隐）</div>
                <div className="acam-tools-chips">
                  {primaryNc.tools.map((tool) => (
                    <button
                      key={tool.toolNumber}
                      type="button"
                      className={`acam-tool-chip acam-mono${
                        hiddenTools.has(tool.toolNumber) ? ' muted' : ''
                      }`}
                      onClick={() => toggleToolVisibility(tool.toolNumber)}
                    >
                      <span
                        className="dot"
                        style={{ background: getToolColor(tool.toolNumber) }}
                      />
                      <span>T{tool.toolNumber}</span>
                      <span className="acam-tool-len">{tool.cutLengthMm}mm</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </aside>

          {/* Right Pane: Interactive Konva Backplot Canvas */}
          <div ref={canvasWrapRef} className="acam-plot-pane">
            <div className="acam-plot-toolbar">
              <label className="acam-plot-toggle">
                <input
                  type="checkbox"
                  checked={showRapids}
                  onChange={(e) => setShowRapids(e.target.checked)}
                />
                <span className="acam-swatch-rapid" />
                <span>显示快速定位 (G0)</span>
              </label>

              {overlayNc && (
                <label className="acam-plot-toggle acam-overlay-chip">
                  <input
                    type="checkbox"
                    checked={showOverlay}
                    onChange={(e) => setShowOverlay(e.target.checked)}
                  />
                  <span className="acam-swatch-overlay" />
                  <span>叠加层：{overlayNc.fileName}</span>
                </label>
              )}

              {primaryNc && (
                <span className="acam-bbox-pill acam-mono">
                  轨迹范围: X[{primaryNc.bbox.minX.toFixed(2)}..{primaryNc.bbox.maxX.toFixed(2)}] Y[
                  {primaryNc.bbox.minY.toFixed(2)}..{primaryNc.bbox.maxY.toFixed(2)}]
                </span>
              )}
            </div>

            <Stage
              ref={stageRef}
              width={stageW}
              height={stageH}
              x={stageX}
              y={stageY}
              scaleX={zoom}
              scaleY={zoom}
              draggable
              onWheel={handleWheel}
              onDragMove={handleDragMove}
              onDragEnd={handleDragMove}
              onMouseMove={handleMouseMove}
              onMouseLeave={() => setCursorWorld(null)}
            >
              <Layer listening={false}>
                {gridLines.minor.map((pts, idx) => (
                  <Line
                    key={`mn-${idx}`}
                    points={pts}
                    stroke="#1e293b"
                    strokeWidth={1}
                    strokeScaleEnabled={false}
                  />
                ))}
                {gridLines.major.map((pts, idx) => (
                  <Line
                    key={`mj-${idx}`}
                    points={pts}
                    stroke="#334155"
                    strokeWidth={1}
                    strokeScaleEnabled={false}
                  />
                ))}
                <Line
                  points={[gridLines.minWorldX, 0, gridLines.maxWorldX, 0]}
                  stroke="#7f1d1d"
                  strokeWidth={1.2}
                  strokeScaleEnabled={false}
                />
                <Line
                  points={[0, -gridLines.minWorldY, 0, -gridLines.maxWorldY]}
                  stroke="#14532d"
                  strokeWidth={1.2}
                  strokeScaleEnabled={false}
                />
                <Circle
                  x={0}
                  y={0}
                  radius={4.5 * inverseScale}
                  fill="#0f172a"
                  stroke="#f8fafc"
                  strokeWidth={1.6}
                  strokeScaleEnabled={false}
                />
                <Text
                  x={6 * inverseScale}
                  y={5 * inverseScale}
                  text="(0,0)"
                  fontSize={11}
                  fontFamily="Consolas, monospace"
                  fill="#94a3b8"
                  scaleX={inverseScale}
                  scaleY={inverseScale}
                />
              </Layer>

              <Layer listening={false}>
                {primaryStaticStrokes.rapids.map((r) => (
                  <Line
                    key={r.key}
                    points={r.points}
                    stroke="rgba(245, 158, 11, 0.25)"
                    strokeWidth={1}
                    dash={[4, 4]}
                    strokeScaleEnabled={false}
                  />
                ))}
                {primaryStaticStrokes.cuts.map((c) => (
                  <Line
                    key={c.key}
                    points={c.points}
                    stroke={getToolColor(c.toolNumber)}
                    opacity={0.26}
                    strokeWidth={1.4}
                    strokeScaleEnabled={false}
                  />
                ))}
              </Layer>

              {overlayStaticStrokes.length > 0 && (
                <Layer listening={false}>
                  {overlayStaticStrokes.map((ov) => (
                    <Line
                      key={ov.key}
                      points={ov.points}
                      stroke="#f43f5e"
                      opacity={0.85}
                      strokeWidth={1.8}
                      dash={[5, 3]}
                      strokeScaleEnabled={false}
                    />
                  ))}
                </Layer>
              )}

              {activeFrame && (
                <Layer listening={false}>
                  {activeFrame.executedCuts.map((ex) => (
                    <Line
                      key={ex.key}
                      points={ex.points}
                      stroke={getToolColor(ex.toolNumber)}
                      strokeWidth={2.1}
                      lineCap="round"
                      lineJoin="round"
                      strokeScaleEnabled={false}
                    />
                  ))}
                  {activeFrame.activeRapidLine && (
                    <Line
                      points={activeFrame.activeRapidLine}
                      stroke="#fbbf24"
                      strokeWidth={2}
                      dash={[6, 4]}
                      strokeScaleEnabled={false}
                    />
                  )}
                  <Circle
                    x={activeFrame.curX}
                    y={-activeFrame.curY}
                    radius={1.5}
                    fill="rgba(250, 204, 21, 0.25)"
                    stroke="#facc15"
                    strokeWidth={1.8}
                    strokeScaleEnabled={false}
                  />
                  <Circle
                    x={activeFrame.curX}
                    y={-activeFrame.curY}
                    radius={3.5 * inverseScale}
                    fill="#facc15"
                    stroke="#0f172a"
                    strokeWidth={1.2}
                    strokeScaleEnabled={false}
                  />
                </Layer>
              )}
            </Stage>

            <div className="acam-plot-zoom">
              <button
                type="button"
                className="acam-z-btn"
                title="放大"
                onClick={() => zoomByFactor(1.3)}
              >
                <Plus size={15} />
              </button>
              <button
                type="button"
                className="acam-z-btn"
                title="缩小"
                onClick={() => zoomByFactor(1 / 1.3)}
              >
                <Minus size={15} />
              </button>
              <button
                type="button"
                className="acam-z-btn"
                title="适应画布"
                onClick={() => fitToView()}
              >
                <Maximize2 size={14} />
              </button>
            </div>

            <div className="acam-cursor-hud acam-mono">
              <Crosshair size={12} />
              {cursorWorld ? (
                <span>
                  X: {cursorWorld.x.toFixed(3)} &nbsp; Y: {cursorWorld.y.toFixed(3)}
                </span>
              ) : (
                <span>滚轮缩放 · 拖拽平移 · 可直接拖入 .NC 文件</span>
              )}
              <span className="acam-sep">|</span>
              <span>网格 {gridLines.step}mm</span>
            </div>

            {!primaryNc && (
              <div className="acam-empty-nc">
                <FileUp size={36} />
                <h3>拖入任意 .NC 文件即可开始刀路仿真</h3>
                <p>支持 Fanuc / Mastercam / 维宏 NcStudio / Mach3，支持双 NC 叠图逐微米对比</p>
              </div>
            )}
          </div>
        </div>

        <footer className="acam-cimco-footer">
          <div className="acam-transport">
            <button type="button" className="acam-tr-btn" title="回到起点" onClick={jumpToStart}>
              <SkipBack size={15} />
            </button>
            <button
              type="button"
              className="acam-tr-btn"
              title="上一步 (↑)"
              onClick={() => stepLine(-1)}
            >
              <ChevronLeft size={16} />
            </button>
            <button
              type="button"
              className="acam-tr-btn play-btn"
              title={playing ? '暂停 (Space)' : '播放 (Space)'}
              onClick={togglePlay}
            >
              {playing ? <Pause size={15} /> : <Play size={15} />}
              <span>{playing ? '暂停' : '播放'}</span>
            </button>
            <button
              type="button"
              className="acam-tr-btn"
              title="下一步 (↓)"
              onClick={() => stepLine(1)}
            >
              <ChevronRight size={16} />
            </button>
            <button type="button" className="acam-tr-btn" title="跳到终点" onClick={jumpToEnd}>
              <SkipForward size={15} />
            </button>

            <input
              type="range"
              min={0}
              max={100}
              step={0.05}
              className="acam-tr-slider"
              value={activeFrame ? activeFrame.progressPct : 0}
              onChange={(e) => {
                if (!primaryNc) return
                setSimDist((Number(e.target.value) / 100) * primaryNc.totalSimDist)
              }}
            />

            <button
              type="button"
              className="acam-tr-btn acam-mono"
              title="切换播放速度"
              onClick={cycleSpeed}
            >
              {speed}×
            </button>
          </div>

          {activeFrame && (
            <div className="acam-dro acam-mono">
              <span
                className="acam-dro-tag"
                style={{ background: getToolColor(activeFrame.toolNumber) }}
              >
                T{activeFrame.toolNumber}
              </span>
              <span className="acam-dro-mode">{activeFrame.modeLabel}</span>
              <span>行 {activeFrame.lineNumber}</span>
              <span className="acam-dro-coord">
                X <strong>{activeFrame.curX.toFixed(3)}</strong>
              </span>
              <span className="acam-dro-coord">
                Y <strong>{activeFrame.curY.toFixed(3)}</strong>
              </span>
              <span className="acam-dro-coord">
                Z <strong>{activeFrame.curZ.toFixed(3)}</strong>
              </span>
              <span>F{Math.round(activeFrame.feed)}</span>
              {activeFrame.spindle > 0 && <span>S{Math.round(activeFrame.spindle)}</span>}
            </div>
          )}
        </footer>
      </div>

      {isDraggingOver && (
        <div className="acam-nc-drop-mask">
          <div className="acam-nc-drop-card">
            <FileUp size={40} />
            <span>松开鼠标导入 .NC 文件进行刀路反绘仿真</span>
          </div>
        </div>
      )}
    </div>,
    document.body
  )
}

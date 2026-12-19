import { Button, Empty, InputNumber, Tooltip } from 'antd'
import { Focus, Hand, Minus, Plus, Redo2, RotateCcw, Sparkles, Trash2, Undo2, Upload, Waypoints } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { roundRadii, type AttachmentHandle } from './attachmentGeometry'
import {
  applySmoothBrush, cloneContour, deleteVertex, deleteVertices,
  findNearestEdge, fuseContourWithAttachmentsSvgPath, insertVertexOnEdge, moveVertex, openRing,
  type ContourEditTool, type VertexRef,
} from './contourEditing'
import type { Background, Box, Contour, EditTab, ImageEditOptions, Point, ProcessedArtwork, RoundHoleItem } from './types'

const fit = { x: 0, y: 0, zoom: 1 }
const noPoint = { x: 0, y: 0 }
type DragKind = 'pan' | 'hole' | 'background' | 'artwork' | 'contour-smooth' | 'contour-vertex' | 'marquee'
type Drag = {
  kind: DragKind
  id: number
  start: Point
  original: Point
  next: Point
  holeId?: string
  lastPoint?: Point
  vertexRef?: VertexRef
  contourChanged?: boolean
}
type Props = {
  tab: EditTab; artworkUrl?: string; backgroundUrl?: string; options: ImageEditOptions;
  output?: ProcessedArtwork; background: Background;
  dropActive?: boolean;
  canUndoAttachment: boolean;
  onUndoAttachment: () => void;
  onHoleMove: (holeId: string, point: Point) => void;
  holeHandles: AttachmentHandle[];
  selectedHoleId?: string;
  positionHole: (holeId: string, point: Point) => AttachmentHandle;
  onSelectHole: (holeId?: string) => void;
  onBackgroundMove: (point: Point) => void; onArtworkMove: (point: Point) => void;
  contourTool: ContourEditTool;
  onContourToolChange: (tool: ContourEditTool) => void;
  brushRadiusMm: number;
  onBrushRadiusChange: (radius: number) => void;
  editableContour?: Contour;
  safeBaseContour?: Contour;
  roundHoles: RoundHoleItem[];
  standeePosition: Point;
  contourSyncing?: boolean;
  hasCustomOutline: boolean;
  canUndoContour: boolean;
  canRedoContour: boolean;
  onContourCommit: (contour: Contour) => void;
  onGlobalSmoothContour: () => void;
  onUndoContour: () => void;
  onRedoContour: () => void;
  onResetContour: () => void;
  onOptions: (change: Partial<ImageEditOptions>) => void;
}

function svgPoint(element: SVGGraphicsElement | null, x: number, y: number) {
  const matrix = element?.getScreenCTM?.()
  return matrix ? new DOMPoint(x, y).matrixTransform(matrix.inverse()) : undefined
}

function sameVertex(a: VertexRef, b: VertexRef) {
  return a.polyIndex === b.polyIndex && a.ringIndex === b.ringIndex && a.vertexIndex === b.vertexIndex
}

export default function ImageEditCanvas({
  tab, artworkUrl, backgroundUrl, options, output, background, dropActive, canUndoAttachment, onUndoAttachment,
  holeHandles, selectedHoleId, positionHole, onSelectHole, onHoleMove, onBackgroundMove, onArtworkMove,
  contourTool, onContourToolChange, brushRadiusMm, onBrushRadiusChange,
  editableContour, safeBaseContour, roundHoles, standeePosition, contourSyncing, hasCustomOutline, canUndoContour, canRedoContour,
  onContourCommit, onGlobalSmoothContour, onUndoContour, onRedoContour, onResetContour, onOptions,
}: Props) {
  const svg = useRef<SVGSVGElement>(null)
  const content = useRef<SVGGElement>(null)
  const space = useRef(false)
  const gesture = useRef<Drag | null>(null)
  const dragFrame = useRef<number | null>(null)
  const liveContourRef = useRef<Contour | null>(null)
  const [drag, setDrag] = useState<Drag | null>(null)
  const [liveContour, setLiveContour] = useState<Contour | null>(null)
  const [brushCursor, setBrushCursor] = useState<Point | null>(null)
  const [selectedVertices, setSelectedVertices] = useState<VertexRef[]>([])
  const [view, setView] = useState(fit)
  const id = useId()
  const box: Box = output?.viewBox ?? [0, 0, Math.max(0.001, options.widthMm), Math.max(0.001, options.heightMm)]
  const [left, top, width, height] = box
  const { inner, outer } = roundRadii(options)
  const maxHoleOuter = holeHandles.reduce((max, h) => Math.max(max, h.outer ?? outer), outer)
  const attachmentMargin = tab === 'holes' ? Math.max(inner + maxHoleOuter, options.standeeStepHeightMm + 1) : 0
  const boundsMargin = Math.max(attachmentMargin, Math.max(width, height) * 0.045)
  const center = { x: left + width / 2, y: top + height / 2 }
  const canEditContour = Boolean(editableContour?.length)
  const isContourEditing = tab === 'canvas' && contourTool !== 'view' && canEditContour
  const activeContour = liveContour ?? editableContour

  function zoomBy(scale: number, about: Point) {
    setView(current => {
      const zoom = Math.min(16, Math.max(0.25, current.zoom * scale))
      const ratio = zoom / current.zoom
      return { zoom, x: about.x - (about.x - current.x) * ratio, y: about.y - (about.y - current.y) * ratio }
    })
  }

  useEffect(() => {
    const element = svg.current
    if (!element) return
    const wheel = (event: WheelEvent) => {
      if (gesture.current) return
      const point = svgPoint(element, event.clientX, event.clientY)
      if (!point) return
      event.preventDefault()
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1)
      zoomBy(Math.exp(-delta * 0.0015), point)
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, [Boolean(artworkUrl)])

  useEffect(() => () => {
    if (dragFrame.current !== null) cancelAnimationFrame(dragFrame.current)
  }, [])

  useEffect(() => {
    if (contourTool !== 'vertex') setSelectedVertices([])
    if (contourTool !== 'smooth') setBrushCursor(null)
  }, [contourTool])

  function begin(event: PointerEvent<SVGElement>, requested?: DragKind, meta?: { holeId?: string; vertexRef?: VertexRef }) {
    const wantsPan = event.button === 1 || (event.button === 0 && space.current)
    let kind: DragKind | undefined
    if (wantsPan) {
      kind = 'pan'
    } else if (event.button !== 0) {
      return
    } else if (requested) {
      kind = requested
    } else if (isContourEditing) {
      if (contourTool === 'smooth') kind = 'contour-smooth'
      else if (contourTool === 'vertex') {
        const pt = svgPoint(content.current, event.clientX, event.clientY)
        if (pt && activeContour) {
          const hitDist = Math.max(0.8, (Math.max(width, height) / 90) / view.zoom)
          const edgeHit = findNearestEdge(activeContour, { x: pt.x, y: pt.y }, hitDist)
          if (edgeHit) {
            event.stopPropagation()
            event.preventDefault()
            const inserted = insertVertexOnEdge(activeContour, edgeHit.polyIndex, edgeHit.ringIndex, edgeHit.edgeIndex, edgeHit.point)
            const newRef: VertexRef = { polyIndex: edgeHit.polyIndex, ringIndex: edgeHit.ringIndex, vertexIndex: edgeHit.edgeIndex + 1 }
            setSelectedVertices([newRef])
            liveContourRef.current = inserted
            setLiveContour(inserted)
            svg.current?.focus({ preventScroll: true })
            svg.current?.setPointerCapture?.(event.pointerId)
            const next: Drag = {
              kind: 'contour-vertex',
              id: event.pointerId,
              start: { x: pt.x, y: pt.y },
              original: edgeHit.point,
              next: edgeHit.point,
              vertexRef: newRef,
              contourChanged: true,
            }
            gesture.current = next
            setDrag(next)
            return
          }
        }
        kind = 'marquee'
      }
    } else if (tab === 'background' && backgroundUrl) {
      kind = 'background'
    } else {
      kind = 'pan'
    }

    if (!kind) return
    if (kind === 'background' && !backgroundUrl) return
    const start = svgPoint(kind === 'pan' ? svg.current : content.current, event.clientX, event.clientY)
    if (!start) return

    let original: Point = noPoint
    let contourChanged = false
    if (kind === 'pan') {
      original = view
    } else if (kind === 'hole') {
      const targetHole = holeHandles.find(h => h.id === meta?.holeId) ?? holeHandles[0]
      original = targetHole ? { x: targetHole.x, y: targetHole.y } : noPoint
    } else if (kind === 'artwork') {
      original = { x: options.imageOffsetXMm, y: options.imageOffsetYMm }
    } else if (kind === 'background') {
      original = background
    } else if (kind === 'marquee') {
      original = { x: start.x, y: start.y }
      if (!event.shiftKey) setSelectedVertices([])
    } else if (kind === 'contour-smooth' || kind === 'contour-vertex') {
      if (!activeContour) return
      original = { x: start.x, y: start.y }
      if (kind === 'contour-smooth') {
        const smoothed = applySmoothBrush(activeContour, original, brushRadiusMm, 0.88, safeBaseContour, options.outlineOffsetMm)
        contourChanged = smoothed !== activeContour
        liveContourRef.current = smoothed
        setLiveContour(smoothed)
      } else {
        liveContourRef.current = cloneContour(activeContour)
        setLiveContour(liveContourRef.current)
      }
    }

    event.stopPropagation()
    event.preventDefault()
    if (kind === 'hole') {
      onSelectHole(meta?.holeId)
      event.currentTarget.focus({ preventScroll: true })
    } else if (kind === 'contour-vertex' && meta?.vertexRef) {
      setSelectedVertices([meta.vertexRef])
      svg.current?.focus({ preventScroll: true })
    } else {
      svg.current?.focus({ preventScroll: true })
    }
    svg.current?.setPointerCapture?.(event.pointerId)
    const next: Drag = {
      kind,
      id: event.pointerId,
      start: { x: start.x, y: start.y },
      original,
      next: original,
      holeId: meta?.holeId,
      lastPoint: { x: start.x, y: start.y },
      vertexRef: meta?.vertexRef,
      contourChanged,
    }
    gesture.current = next
    setDrag(next)
  }

  function move(event: PointerEvent<SVGSVGElement>) {
    const current = gesture.current
    if (!current) {
      if (isContourEditing && contourTool === 'smooth') {
        const pt = svgPoint(content.current, event.clientX, event.clientY)
        if (pt) setBrushCursor({ x: pt.x, y: pt.y })
      }
      return
    }
    if (current.id !== event.pointerId) return
    const pointer = svgPoint(current.kind === 'pan' ? svg.current : content.current, event.clientX, event.clientY)
    if (!pointer) return
    const pt = { x: pointer.x, y: pointer.y }

    if (current.kind === 'contour-smooth' || current.kind === 'contour-vertex') {
      if (current.kind === 'contour-smooth') setBrushCursor(pt)
      const base = liveContourRef.current
      if (!base) return
      let updated = base
      if (current.kind === 'contour-smooth') {
        if (!current.lastPoint || Math.hypot(pt.x - current.lastPoint.x, pt.y - current.lastPoint.y) >= Math.max(0.12, brushRadiusMm * 0.14)) {
          updated = applySmoothBrush(base, pt, brushRadiusMm, 0.88, safeBaseContour, options.outlineOffsetMm)
          current.lastPoint = pt
          current.contourChanged ||= updated !== base
        }
      } else if (current.kind === 'contour-vertex' && current.vertexRef) {
        updated = moveVertex(base, current.vertexRef, pt)
        current.contourChanged = true
      }
      liveContourRef.current = updated
      if (dragFrame.current === null) {
        dragFrame.current = requestAnimationFrame(() => {
          dragFrame.current = null
          if (liveContourRef.current) setLiveContour(liveContourRef.current)
        })
      }
      return
    }

    if (current.kind === 'marquee') {
      current.next = pt
      if (dragFrame.current === null) {
        dragFrame.current = requestAnimationFrame(() => {
          dragFrame.current = null
          if (gesture.current === current) setDrag({ ...current })
        })
      }
      return
    }

    const dy = current.kind === 'hole' && options.mode === 'standee' ? 0 : pointer.y - current.start.y
    current.next = { x: current.original.x + pointer.x - current.start.x, y: current.original.y + dy }
    if (current.kind === 'pan') setView(view => ({ ...view, ...current.next }))
    else if (dragFrame.current === null) {
      dragFrame.current = requestAnimationFrame(() => {
        dragFrame.current = null
        if (gesture.current === current) setDrag({ ...current })
      })
    }
  }

  function finish(event: PointerEvent<SVGSVGElement>, commit: boolean) {
    const current = gesture.current
    if (!current || current.id !== event.pointerId) return
    if (commit) move(event)
    gesture.current = null
    if (dragFrame.current !== null) {
      cancelAnimationFrame(dragFrame.current)
      dragFrame.current = null
    }
    setDrag(null)

    if (current.kind === 'marquee') {
      if (commit && activeContour) {
        const minX = Math.min(current.start.x, current.next.x)
        const maxX = Math.max(current.start.x, current.next.x)
        const minY = Math.min(current.start.y, current.next.y)
        const maxY = Math.max(current.start.y, current.next.y)
        if (maxX - minX > 0.2 || maxY - minY > 0.2) {
          const picked: VertexRef[] = []
          activeContour.forEach((poly, pi) => poly.forEach((ring, ri) => openRing(ring).forEach(([vx, vy], vi) => {
            if (vx >= minX && vx <= maxX && vy >= minY && vy <= maxY) {
              picked.push({ polyIndex: pi, ringIndex: ri, vertexIndex: vi })
            }
          })))
          setSelectedVertices(prev => event.shiftKey
            ? [...prev, ...picked.filter(p => !prev.some(existing => sameVertex(existing, p)))]
            : picked)
        }
      }
      return
    }

    if (current.kind === 'contour-smooth' || current.kind === 'contour-vertex') {
      const committed = liveContourRef.current
      liveContourRef.current = null
      setLiveContour(null)
      if (commit && current.contourChanged && committed) {
        onContourCommit(committed)
      }
      return
    }

    const holeId = current.holeId ?? selectedHoleId ?? holeHandles[0]?.id ?? 'hole-1'
    const next = current.kind === 'hole' ? positionHole(holeId, current.next) : current.next
    const point = { x: Number(next.x.toFixed(3)), y: Number(next.y.toFixed(3)) }
    if (!commit || Math.hypot(point.x - current.original.x, point.y - current.original.y) < 0.005) return
    if (current.kind === 'hole') onHoleMove(holeId, point)
    if (current.kind === 'background') onBackgroundMove(point)
    if (current.kind === 'artwork') onArtworkMove(point)
  }

  const whiteOnly = tab === 'whiteInk'
  const placement: Box = output?.placement ?? [0, 0, options.widthMm, options.heightMm]
  const [artX, artY, artWidth, artHeight] = placement
  const artDelta = drag?.kind === 'artwork' ? { x: drag.next.x - drag.original.x, y: drag.next.y - drag.original.y } : noPoint
  const cutlineIndex = output && output.strokes.length > 1 ? 1 : 0
  // Fuse active holes & standee onto live/pending contour via Clipper2 so holes & standees NEVER disappear while brushing or syncing!
  const previewContour = liveContour ?? (contourSyncing ? editableContour : undefined)
  const liveDragPath = useMemo(
    () => (previewContour ? fuseContourWithAttachmentsSvgPath(previewContour, options, roundHoles, standeePosition) : undefined),
    [options, previewContour, roundHoles, standeePosition],
  )
  const cutline = liveDragPath || output?.strokes[cutlineIndex]?.path
  const artworkClip = liveDragPath || output?.artworkClip
  const bg = drag?.kind === 'background' ? drag.next : background
  const renderedHoles = holeHandles.map(handle => {
    const holeId = handle.id ?? 'hole-1'
    if (drag?.kind === 'hole' && (drag.holeId ?? holeHandles[0]?.id) === handle.id) {
      return { ...positionHole(holeId, drag.next), id: holeId }
    }
    return { ...handle, id: holeId }
  })
  const canMoveArtwork = tab === 'canvas' && contourTool === 'view' && !!output && options.outlineShape !== 'customize'
  const coords = { x: left, y: top, width, height }
  const colorLayer = background.mode === 'gradient' ? `url(#${id}-gradient)` : background.color
  const vertexRadius = Math.max(0.45, Math.min(2.4, (Math.max(width, height) / 120) / view.zoom))
  const marqueeRect = drag?.kind === 'marquee' ? {
    x: Math.min(drag.start.x, drag.next.x),
    y: Math.min(drag.start.y, drag.next.y),
    width: Math.abs(drag.next.x - drag.start.x),
    height: Math.abs(drag.next.y - drag.start.y),
  } : null

  function deleteSelectedNodes() {
    if (!activeContour || !selectedVertices.length) return
    const next = deleteVertices(activeContour, selectedVertices)
    setSelectedVertices([])
    onContourCommit(next)
  }

  function moveHoleByKey(event: KeyboardEvent<SVGElement>, hole: AttachmentHandle) {
    const offset: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }
    const direction = offset[event.key]
    if (!direction) return
    event.preventDefault()
    event.stopPropagation()
    if (options.mode === 'standee' && direction[1]) return
    const holeId = hole.id ?? 'hole-1'
    const step = event.shiftKey ? 1 : 0.1
    const next = positionHole(holeId, { x: hole.x + direction[0] * step, y: hole.y + direction[1] * step })
    onSelectHole(holeId)
    onHoleMove(holeId, { x: Number(next.x.toFixed(3)), y: Number(next.y.toFixed(3)) })
  }

  function handleCanvasKeyDown(event: KeyboardEvent<SVGSVGElement>) {
    if (event.code === 'Space') {
      event.preventDefault()
      space.current = true
      return
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
      if (tab === 'holes' && !event.shiftKey && canUndoAttachment) {
        event.preventDefault()
        onUndoAttachment()
      } else if (tab === 'canvas') {
        event.preventDefault()
        if (event.shiftKey) {
          if (canRedoContour) onRedoContour()
        } else if (canUndoContour) {
          onUndoContour()
        }
      }
      return
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'y') {
      if (tab === 'canvas' && canRedoContour) {
        event.preventDefault()
        onRedoContour()
      }
      return
    }
    if (tab === 'canvas' && contourTool === 'smooth') {
      if (event.key === '[') {
        event.preventDefault()
        onBrushRadiusChange(Math.max(0.5, Number((brushRadiusMm - 0.5).toFixed(1))))
        return
      }
      if (event.key === ']') {
        event.preventDefault()
        onBrushRadiusChange(Math.min(15, Number((brushRadiusMm + 0.5).toFixed(1))))
        return
      }
    }
    if (tab === 'canvas' && contourTool === 'vertex' && selectedVertices.length > 0 && (event.key === 'Delete' || event.key === 'Backspace')) {
      event.preventDefault()
      deleteSelectedNodes()
    }
  }

  const svgClassName = [
    'order-image-svg',
    drag ? `is-${drag.kind}` : '',
    isContourEditing ? `is-contour-${contourTool}` : '',
  ].filter(Boolean).join(' ')

  return <div className="order-image-canvas-wrap">
    {artworkUrl && tab === 'canvas' && (
      <div className="order-image-canvas-toolbar" aria-label="巡边画布工具栏">
        <div className="order-image-toolbar-row">
          <Tooltip title="浏览 / 平移画布">
            <Button size="small" type={contourTool === 'view' ? 'primary' : 'text'} aria-label="浏览工具" icon={<Hand size={14} />} onClick={() => onContourToolChange('view')} />
          </Tooltip>
          <Tooltip title="调节点（拖拽框选多个节点后按 Delete 删除，或拖动节点/点击曲线加点）">
            <Button size="small" type={contourTool === 'vertex' ? 'primary' : 'text'} aria-label="节点编辑" icon={<Waypoints size={14} />} disabled={!canEditContour} onClick={() => onContourToolChange('vertex')}>调节点</Button>
          </Tooltip>
          <Tooltip title="沿边缘拖动以平滑曲线，保留主要节点。按 [ / ] 调范围。">
            <Button size="small" type={contourTool === 'smooth' ? 'primary' : 'text'} aria-label="平滑笔刷" icon={<Sparkles size={14} />} disabled={!canEditContour} onClick={() => onContourToolChange('smooth')}>平滑</Button>
          </Tooltip>
          {contourTool === 'smooth' && (
            <span className="order-image-brush-size" aria-label="画笔大小快捷调节">
              <Button size="small" type="text" aria-label="减小范围" icon={<Minus size={12} />} onClick={() => onBrushRadiusChange(Math.max(0.5, Number((brushRadiusMm - 0.5).toFixed(1))))} />
              <span>{brushRadiusMm.toFixed(1)}mm</span>
              <Button size="small" type="text" aria-label="增大范围" icon={<Plus size={12} />} onClick={() => onBrushRadiusChange(Math.min(15, Number((brushRadiusMm + 0.5).toFixed(1))))} />
            </span>
          )}
          {contourTool === 'vertex' && selectedVertices.length > 0 && (
            <Tooltip title="删除框选节点 (Delete)">
              <Button size="small" danger type="primary" aria-label="删除选中节点" icon={<Trash2 size={13} />} onClick={deleteSelectedNodes}>
                删节点({selectedVertices.length})
              </Button>
            </Tooltip>
          )}
          <span className="order-image-toolbar-divider" />
          <Tooltip title="平滑轮廓曲线，保留主要节点、孔位和插口">
            <Button size="small" type="text" aria-label="一键平滑" icon={<Sparkles size={14} />} disabled={!canEditContour} onClick={onGlobalSmoothContour}>一键平滑</Button>
          </Tooltip>
          <Tooltip title="撤销 (Ctrl+Z)">
            <Button size="small" type="text" aria-label="撤销" icon={<Undo2 size={14} />} disabled={!canUndoContour} onClick={onUndoContour} />
          </Tooltip>
          <Tooltip title="重做 (Ctrl+Y)">
            <Button size="small" type="text" aria-label="重做" icon={<Redo2 size={14} />} disabled={!canRedoContour} onClick={onRedoContour} />
          </Tooltip>
          {hasCustomOutline && (
            <Tooltip title="恢复自动巡边">
              <Button size="small" type="text" aria-label="恢复自动巡边" icon={<RotateCcw size={14} />} onClick={onResetContour} />
            </Tooltip>
          )}
          <span className="order-image-toolbar-divider" />
          {[1.5, 2, 3].map(mm => (
            <Button
              key={mm}
              size="small"
              type={options.outlineOffsetMm === mm && !hasCustomOutline ? 'primary' : 'default'}
              onClick={() => onOptions({ outlineOffsetMm: mm })}
            >
              外扩 {mm}mm
            </Button>
          ))}
          <label className="order-image-toolbar-field">
            <span>外扩</span>
            <InputNumber size="small" aria-label="巡边外扩（mm）" step={0.1} value={options.outlineOffsetMm}
              onChange={value => { if (value !== null) onOptions({ outlineOffsetMm: value }) }} />
          </label>
          <label className="order-image-toolbar-field">
            <span>刀具</span>
            <InputNumber size="small" aria-label="刀具直径（mm）" min={0} step={0.5} value={options.toolDiameterMm}
              onChange={value => { if (value !== null) onOptions({ toolDiameterMm: value }) }} />
          </label>
          {options.outlineShape === 'customize' && (
            <Tooltip title={hasCustomOutline ? '修改桥宽会重新巡边。填 0 关闭自动连接。' : '连接分离的轮廓。填 0 关闭自动连接。'}>
              <label className="order-image-toolbar-field">
                <span>桥宽</span>
                <InputNumber size="small" aria-label="连接桥宽（mm）" min={0} step={0.5} value={options.bridgeWidthMm}
                  onChange={value => { if (value !== null) onOptions({ bridgeWidthMm: value }) }} />
              </label>
            </Tooltip>
          )}
          <label className="order-image-toolbar-field">
            <span>宽</span>
            <InputNumber size="small" aria-label="图稿宽度（mm）" min={0} step={0.1} value={options.widthMm}
              onChange={value => { if (value !== null) onOptions({ widthMm: value }) }} />
          </label>
          <label className="order-image-toolbar-field">
            <span>高</span>
            <InputNumber size="small" aria-label="图稿高度（mm）" min={0} step={0.1} value={options.heightMm}
              onChange={value => { if (value !== null) onOptions({ heightMm: value }) }} />
          </label>
        </div>
      </div>
    )}
    <div className={`order-image-stage${dropActive ? ' is-drop-active' : ''}`} data-white-ink={whiteOnly}>
      {dropActive && (
        <div className="order-image-drop-overlay" role="status">
          <Upload size={28} />
          <span>松开鼠标批量导入图稿</span>
        </div>
      )}
      {artworkUrl ? <>
        <svg ref={svg} tabIndex={0} role="img" aria-label={whiteOnly ? '白墨画布' : '图稿 SVG 画布'}
          className={svgClassName}
          viewBox={[left - boundsMargin, top - boundsMargin, width + 2 * boundsMargin, height + 2 * boundsMargin].join(' ')}
          onPointerDown={event => begin(event)} onPointerMove={move} onPointerUp={event => finish(event, true)}
          onPointerCancel={event => finish(event, false)} onLostPointerCapture={event => finish(event, false)}
          onPointerLeave={() => { if (!gesture.current) setBrushCursor(null) }}
          onKeyDown={handleCanvasKeyDown}
          onKeyUp={event => { if (event.code === 'Space') space.current = false }}
          onBlur={() => { space.current = false }}
          onDoubleClick={() => { if (!isContourEditing) setView(fit) }}>
          <title>{isContourEditing ? '按住空格拖动平移 · 滚轮缩放 · Ctrl+Z 撤销' : '滚轮缩放 · 拖动平移 · 双击适应画布'}</title>
          <defs>
            {cutline && <clipPath id={`${id}-background`}><path d={cutline} clipRule="evenodd" /></clipPath>}
            {artworkClip && <clipPath id={`${id}-artwork`}><path d={artworkClip} clipRule="evenodd" /></clipPath>}
            <linearGradient id={`${id}-gradient`} x1="0" y1="0" x2="0" y2="1" gradientTransform={`rotate(${background.angle - 180} .5 .5)`}>
              <stop offset="0" stopColor={background.color} /><stop offset="1" stopColor={background.endColor} />
            </linearGradient>
          </defs>
          <g ref={content} transform={`translate(${view.x} ${view.y}) scale(${view.zoom})`}>
            {!whiteOnly && background.mode !== 'none' && <g opacity={background.opacity} clipPath={cutline ? `url(#${id}-background)` : undefined}>
              {background.mode === 'image'
                ? backgroundUrl && <image href={backgroundUrl} {...coords} preserveAspectRatio="xMidYMid slice"
                  transform={`translate(${center.x + bg.x} ${center.y + bg.y}) rotate(${background.rotation}) scale(${background.scale}) translate(${-center.x} ${-center.y})`} />
                : <rect {...coords} fill={colorLayer} />}
            </g>}
            <g clipPath={artworkClip ? `url(#${id}-artwork)` : undefined}>
              {!whiteOnly && <image href={artworkUrl} x={artX + artDelta.x} y={artY + artDelta.y} width={artWidth} height={artHeight} preserveAspectRatio="none"
                className={canMoveArtwork ? 'order-image-draggable' : undefined} onPointerDown={canMoveArtwork ? event => begin(event, 'artwork') : undefined} />}
              {whiteOnly && options.whiteInk && output?.whiteInkDataUrl &&
                <image href={output.whiteInkDataUrl} x={artX} y={artY} width={artWidth} height={artHeight} preserveAspectRatio="none" opacity={options.whiteInkOpacity} />}
            </g>
            {!whiteOnly && output?.strokes.map((stroke, index) => <path key={index} d={index === cutlineIndex ? cutline : stroke.path}
              fill="none" stroke={stroke.color} strokeWidth={stroke.width} pointerEvents="none" />)}
            {!whiteOnly && isContourEditing && contourTool === 'vertex' && activeContour && (
              <g className="order-image-contour-vertices">
                {activeContour.map((poly, pi) => poly.map((ring, ri) => openRing(ring).map(([vx, vy], vi) => {
                  const ref: VertexRef = { polyIndex: pi, ringIndex: ri, vertexIndex: vi }
                  const isSelected = selectedVertices.some(item => sameVertex(item, ref))
                  return (
                    <circle
                      key={`${pi}-${ri}-${vi}`}
                      cx={vx}
                      cy={vy}
                      r={isSelected ? vertexRadius * 1.35 : vertexRadius}
                      className={`order-image-vertex-handle${isSelected ? ' is-selected' : ''}`}
                      onPointerDown={event => begin(event, 'contour-vertex', { vertexRef: ref })}
                      onDoubleClick={event => {
                        event.stopPropagation()
                        const next = deleteVertex(activeContour, ref)
                        setSelectedVertices([])
                        onContourCommit(next)
                      }}
                    />
                  )
                })))}
              </g>
            )}
            {marqueeRect && (
              <rect
                x={marqueeRect.x}
                y={marqueeRect.y}
                width={marqueeRect.width}
                height={marqueeRect.height}
                className="order-image-marquee"
              />
            )}
            {!whiteOnly && isContourEditing && contourTool === 'smooth' && brushCursor && (
              <circle
                cx={brushCursor.x}
                cy={brushCursor.y}
                r={brushRadiusMm}
                className={`order-image-brush-cursor is-${contourTool}`}
              />
            )}
            {tab === 'holes' && options.mode !== 'outline' && renderedHoles.map((hole, index) => {
              const isSelected = options.mode === 'standee' || hole.id === (selectedHoleId ?? renderedHoles[0]?.id)
              const hInner = hole.inner ?? inner
              const hOuter = hole.outer ?? outer
              const label = options.mode === 'standee'
                ? '拖动插口'
                : renderedHoles.length > 1 ? `拖动圆孔 ${index + 1}` : '拖动圆孔'
              return (
                <g key={hole.id} transform={`translate(${hole.x} ${hole.y})`}
                  className={`order-image-draggable${isSelected ? ' is-selected-hole' : ' is-unselected-hole'}`}
                  role="button" tabIndex={0} aria-label={label}
                  onPointerDown={event => begin(event, 'hole', { holeId: hole.id })}
                  onKeyDown={event => moveHoleByKey(event, hole)}>
                  <title>{options.mode === 'standee' ? '横向拖动插口，使其吸附到轮廓底部' : '拖动调整圆孔位置'}。方向键移动 0.1 mm，Shift + 方向键移动 1 mm。</title>
                  {options.mode === 'roundHole' ? <>
                    <circle className="order-image-attachment-hit" r={Math.max(hOuter, 3)} />
                    {!hole.insideOutline && <circle className={`order-image-attachment-outline${isSelected ? ' is-active' : ' is-inactive'}`} r={hOuter} />}
                    <circle className={`order-image-attachment-outline${isSelected ? ' is-active' : ' is-inactive'}`} r={hInner} />
                  </> : <>
                    <path className="order-image-attachment-hit" d={hole.path} />
                    <path className="order-image-attachment-outline is-active" d={hole.path} />
                  </>}
                </g>
              )
            })}
          </g>
        </svg>
        <div className="order-image-zoom">
          <Button size="small" aria-label="缩小画布" icon={<Minus size={14} />} onClick={() => zoomBy(1 / 1.25, center)} />
          <span>{Math.round(view.zoom * 100)}%</span>
          <Button size="small" aria-label="放大画布" icon={<Plus size={14} />} onClick={() => zoomBy(1.25, center)} />
          <Button size="small" aria-label="适应画布" icon={<Focus size={14} />} onClick={() => setView(fit)} />
        </div>
      </> : <Empty description={<>点击「导入图稿」或直接批量拖入文件开始编辑<br /><span>PNG、JPEG、WebP、PSD、PDF、AI</span></>} />}
    </div>
  </div>
}

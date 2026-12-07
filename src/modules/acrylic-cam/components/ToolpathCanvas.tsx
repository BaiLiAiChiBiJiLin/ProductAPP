import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent } from 'react'
import { Stage, Layer, Line, Circle, Rect, Text, Group } from 'react-konva'
import type Konva from 'konva'
import {
  Crosshair,
  Maximize2,
  Minus,
  Plus,
  Upload,
} from 'lucide-react'
import {
  type CamGenerationResult,
  type ParsedDxfResult,
  type Point2D,
} from '../cam'

export interface LayerVisibility {
  rawDxf: boolean
  hole: boolean
  rough: boolean
  finish: boolean
  tabs: boolean
}

type Props = {
  active: boolean
  parsedDxf: ParsedDxfResult | null
  camResult: CamGenerationResult | null
  layers: LayerVisibility
  onChangeLayers: (layers: LayerVisibility) => void
  onFileDrop: (file: File) => void
  onRequestUpload: () => void
}

function toKonvaPoints(pts: Point2D[]): number[] {
  const flat: number[] = new Array(pts.length * 2)
  for (let i = 0; i < pts.length; i++) {
    flat[i * 2] = pts[i].x
    // Invert Y so CNC +Y points UP on screen
    flat[i * 2 + 1] = -pts[i].y
  }
  return flat
}

export default function ToolpathCanvas({
  active,
  parsedDxf,
  camResult,
  layers,
  onChangeLayers,
  onFileDrop,
  onRequestUpload,
}: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const stageRef = useRef<Konva.Stage | null>(null)
  const dragDepthRef = useRef(0)

  const [stageWidth, setStageWidth] = useState(800)
  const [stageHeight, setStageHeight] = useState(600)
  const [zoom, setZoom] = useState(8)
  const [stageX, setStageX] = useState(160)
  const [stageY, setStageY] = useState(480)
  const [cursorWorld, setCursorWorld] = useState<Point2D | null>(null)
  const [isDraggingFile, setIsDraggingFile] = useState(false)

  const [hiddenOpIds, setHiddenOpIds] = useState<Set<string>>(() => new Set())
  const [showRapidLinks, setShowRapidLinks] = useState(false)

  const stageSizeRef = useRef({ w: 800, h: 600 })
  stageSizeRef.current = { w: stageWidth, h: stageHeight }

  const fitToView = useCallback(
    (wOverride?: number, hOverride?: number) => {
      const bbox = parsedDxf?.normalizedBBox
      const w = wOverride ?? stageSizeRef.current.w
      const h = hOverride ?? stageSizeRef.current.h
      if (!bbox || (bbox.width < 1e-3 && bbox.height < 1e-3)) {
        setZoom(6)
        setStageX(w * 0.25)
        setStageY(h * 0.75)
        return
      }
      const marginMm = 14
      const contentW = bbox.width + marginMm * 2
      const contentH = bbox.height + marginMm * 2
      const padPx = 64

      const availW = Math.max(120, w - padPx * 2)
      const availH = Math.max(120, h - padPx * 2)
      const nextZoom = Math.max(0.8, Math.min(40, Math.min(availW / contentW, availH / contentH)))

      const centerWorldX = (bbox.minX + bbox.maxX) / 2
      const centerWorldY = (bbox.minY + bbox.maxY) / 2

      setZoom(nextZoom)
      setStageX(w / 2 - centerWorldX * nextZoom)
      setStageY(h / 2 + centerWorldY * nextZoom)
    },
    [parsedDxf]
  )

  // Track container dimensions cleanly across resizes and module tab switches
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const updateSize = () => {
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        const nextW = Math.floor(rect.width)
        const nextH = Math.floor(rect.height)
        setStageWidth(nextW)
        setStageHeight(nextH)
      }
    }
    updateSize()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => updateSize())
    observer.observe(el)
    return () => observer.disconnect()
  }, [active])

  // Re-fit view when parsedDxf changes or module becomes visible
  useEffect(() => {
    if (!active) return
    const frameId = window.requestAnimationFrame(() => {
      const el = containerRef.current
      if (el) {
        const rect = el.getBoundingClientRect()
        if (rect.width > 0 && rect.height > 0) {
          const w = Math.floor(rect.width)
          const h = Math.floor(rect.height)
          setStageWidth(w)
          setStageHeight(h)
          fitToView(w, h)
          return
        }
      }
      fitToView()
    })
    return () => window.cancelAnimationFrame(frameId)
  }, [active, fitToView])

  const inverseScale = 1 / Math.max(zoom, 0.2)

  const gridLines = useMemo(() => {
    const z = Math.max(zoom, 0.2)
    const minWorldX = -stageX / z
    const maxWorldX = (stageWidth - stageX) / z
    const maxWorldY = stageY / z
    const minWorldY = -(stageHeight - stageY) / z

    const targetPx = 48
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

    const maxLines = 160
    let count = 0
    for (let x = startX; x <= endX + 1e-6 && count < maxLines; x += step, count++) {
      if (Math.abs(x) < 1e-4) continue
      const line = [x, -minWorldY, x, -maxWorldY]
      const isMajor = Math.abs(Math.round(x / majorStep) * majorStep - x) < 1e-3
      if (isMajor) major.push(line)
      else minor.push(line)
    }

    count = 0
    for (let y = startY; y <= endY + 1e-6 && count < maxLines; y += step, count++) {
      if (Math.abs(y) < 1e-4) continue
      const line = [minWorldX, -y, maxWorldX, -y]
      const isMajor = Math.abs(Math.round(y / majorStep) * majorStep - y) < 1e-3
      if (isMajor) major.push(line)
      else minor.push(line)
    }

    return { minor, major, step, minWorldX, maxWorldX, minWorldY, maxWorldY }
  }, [zoom, stageX, stageY, stageWidth, stageHeight])

  const rawOuterPaths = useMemo(
    () => (parsedDxf?.outerLoops ?? []).map((loop) => ({ id: loop.id, points: toKonvaPoints(loop.points) })),
    [parsedDxf]
  )

  const sheetFramePath = useMemo(() => {
    const frame = parsedDxf?.sheetFrameLoop
    if (!frame) return null
    return { points: toKonvaPoints(frame.points), bbox: frame.bbox }
  }, [parsedDxf])

  const ignoredSmallPaths = useMemo(
    () => (parsedDxf?.ignoredSmallLoops ?? []).map((loop) => ({ id: loop.id, points: toKonvaPoints(loop.points) })),
    [parsedDxf]
  )

  const rawHolePaths = useMemo(
    () => (parsedDxf?.holeLoops ?? []).map((loop) => ({ id: loop.id, points: toKonvaPoints(loop.points) })),
    [parsedDxf]
  )

  const rawOpenPaths = useMemo(
    () => (parsedDxf?.openPaths ?? []).map((item) => ({ id: item.id, points: toKonvaPoints(item.points) })),
    [parsedDxf]
  )

  const toggleOpVisible = (opId: string) => {
    setHiddenOpIds((prev) => {
      const next = new Set(prev)
      if (next.has(opId)) next.delete(opId)
      else next.add(opId)
      return next
    })
  }

  const dynamicOpLayers = useMemo(() => {
    const ops = camResult?.operations ?? []
    return ops.map((op) => {
      const cutSegs: { id: string; points: number[]; closed: boolean; isLead: boolean; isDrillPoint: boolean }[] = []
      const rapidSegs: { id: string; points: number[] }[] = []
      const leadEndpoints: { id: string; x: number; y: number; isEntry: boolean }[] = []
      let leadCounter = 0

      op.previewSegments.forEach((seg, idx) => {
        if (seg.isRapid) {
          rapidSegs.push({ id: `${op.id}-r-${idx}`, points: toKonvaPoints(seg.points) })
        } else {
          cutSegs.push({
            id: `${op.id}-c-${idx}`,
            points: toKonvaPoints(seg.points),
            closed: seg.closed,
            isLead: Boolean(seg.isLead),
            isDrillPoint: Boolean(seg.isDrillPoint),
          })
          if (seg.isLead && seg.points.length > 0) {
            const isEntry = leadCounter % 2 === 0
            const pt = isEntry ? seg.points[0] : seg.points[seg.points.length - 1]
            leadEndpoints.push({
              id: `${op.id}-lp-${leadCounter}`,
              x: pt.x,
              y: -pt.y,
              isEntry,
            })
            leadCounter++
          }
        }
      })

      return {
        id: op.id,
        kind: op.kind,
        name: op.name,
        toolNumber: op.toolNumber,
        color: op.color,
        visible: !hiddenOpIds.has(op.id),
        isDashed: op.kind === 'outer-rough',
        cutSegs,
        rapidSegs,
        leadEndpoints,
      }
    })
  }, [camResult, hiddenOpIds])

  const tabMarkers = useMemo(
    () =>
      (camResult?.visualTabs ?? []).map((t) => {
        const x = t.position.x
        const y = -t.position.y
        const cx = t.contourPosition.x
        const cy = -t.contourPosition.y
        const dx = x - cx
        const dy = y - cy
        const len = Math.hypot(dx, dy) || 1
        return {
          id: t.id,
          x,
          y,
          cx,
          cy,
          outX: dx / len,
          outY: dy / len,
          width: t.width,
          height: t.height,
        }
      }),
    [camResult]
  )

  const zoomByFactor = (factor: number, pointer?: { x: number; y: number }) => {
    const oldScale = zoom
    const newScale = Math.max(0.5, Math.min(80, oldScale * factor))
    const px = pointer?.x ?? stageWidth / 2
    const py = pointer?.y ?? stageHeight / 2

    const mousePointTo = {
      x: (px - stageX) / oldScale,
      y: (py - stageY) / oldScale,
    }

    setZoom(newScale)
    setStageX(px - mousePointTo.x * newScale)
    setStageY(py - mousePointTo.y * newScale)
  }

  const handleWheel = (e: Konva.KonvaEventObject<WheelEvent>) => {
    e.evt.preventDefault()
    const stage = stageRef.current
    const pointer = stage?.getPointerPosition()
    const factor = e.evt.deltaY < 0 ? 1.14 : 1 / 1.14
    zoomByFactor(factor, pointer ?? undefined)
  }

  const handleDragMove = (e: Konva.KonvaEventObject<DragEvent>) => {
    const stage = e.target.getStage()
    if (!stage || e.target !== stage) return
    setStageX(stage.x())
    setStageY(stage.y())
  }

  const handleMouseMove = () => {
    const stage = stageRef.current
    const pointer = stage?.getPointerPosition()
    if (!pointer) return
    setCursorWorld({
      x: (pointer.x - stageX) / zoom,
      y: -(pointer.y - stageY) / zoom,
    })
  }

  const toggleLayer = (key: keyof LayerVisibility) => {
    onChangeLayers({ ...layers, [key]: !layers[key] })
  }

  const onDragEnter = (e: ReactDragEvent<HTMLDivElement>) => {
    e.preventDefault()
    dragDepthRef.current += 1
    setIsDraggingFile(true)
  }

  const onDragOver = (e: ReactDragEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
  }

  const onDragLeave = (e: ReactDragEvent<HTMLDivElement>) => {
    e.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setIsDraggingFile(false)
  }

  const onDrop = (e: ReactDragEvent<HTMLDivElement>) => {
    e.preventDefault()
    dragDepthRef.current = 0
    setIsDraggingFile(false)
    const file = e.dataTransfer?.files?.[0]
    if (file) onFileDrop(file)
  }

  const partBBox = parsedDxf?.normalizedBBox ?? null
  const isEmpty = !parsedDxf || (parsedDxf.loops.length === 0 && parsedDxf.openPaths.length === 0)

  return (
    <div
      ref={containerRef}
      className="acam-canvas-viewport"
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {/* Top Floating Layer Toggles + Built-in 2D Simulation Bar (Non-overlapping flex row) */}
      <div className="acam-canvas-overlay-top">
        <div className="acam-layer-bar">
          <span className="acam-layer-bar-label">图层</span>
          <label className={`acam-layer-chip${layers.rawDxf ? ' active' : ''}`}>
            <input
              type="checkbox"
              checked={layers.rawDxf}
              onChange={() => toggleLayer('rawDxf')}
            />
            <span className="acam-swatch acam-swatch-dxf" />
            <span>DXF</span>
          </label>

          {dynamicOpLayers.map((opLayer, idx) => (
            <label
              key={opLayer.id}
              className={`acam-layer-chip${opLayer.visible ? ' active' : ''}`}
              title={`第${idx + 1}步 · ${opLayer.name} (${opLayer.toolNumber}号刀 T${opLayer.toolNumber})`}
            >
              <input
                type="checkbox"
                checked={opLayer.visible}
                onChange={() => toggleOpVisible(opLayer.id)}
              />
              <span className="acam-swatch" style={{ background: opLayer.color }} />
              <span>
                第{idx + 1}步 {opLayer.name.slice(0, 6)}
              </span>
            </label>
          ))}

          <label
            className={`acam-layer-chip${showRapidLinks ? ' active' : ''}`}
            title="显示最短空移 G0 跳转路径"
          >
            <input
              type="checkbox"
              checked={showRapidLinks}
              onChange={(e) => setShowRapidLinks(e.target.checked)}
            />
            <span className="acam-swatch" style={{ background: '#f59e0b' }} />
            <span>空移G0</span>
          </label>

          {tabMarkers.length > 0 && (
            <label className={`acam-layer-chip${layers.tabs ? ' active' : ''}`}>
              <input
                type="checkbox"
                checked={layers.tabs}
                onChange={() => toggleLayer('tabs')}
              />
              <span className="acam-swatch acam-swatch-tab" />
              <span>连桥</span>
            </label>
          )}
        </div>
      </div>

      {/* Konva 2D Stage */}
      <Stage
        ref={stageRef}
        width={stageWidth}
        height={stageHeight}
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
        {/* Grid & Origin Axes Layer */}
        <Layer listening={false}>
          {gridLines.minor.map((pts, idx) => (
            <Line
              key={`gmin-${idx}`}
              points={pts}
              stroke="#dde4ec"
              strokeWidth={1}
              strokeScaleEnabled={false}
            />
          ))}
          {gridLines.major.map((pts, idx) => (
            <Line
              key={`gmaj-${idx}`}
              points={pts}
              stroke="#c8d3df"
              strokeWidth={1}
              strokeScaleEnabled={false}
            />
          ))}

          <Line
            points={[gridLines.minWorldX, 0, gridLines.maxWorldX, 0]}
            stroke="#fca5a5"
            strokeWidth={1.25}
            strokeScaleEnabled={false}
          />
          <Line
            points={[0, -gridLines.minWorldY, 0, -gridLines.maxWorldY]}
            stroke="#86efac"
            strokeWidth={1.25}
            strokeScaleEnabled={false}
          />

          <Line
            points={[0, 0, 8 * inverseScale * 3, 0]}
            stroke="#dc2626"
            strokeWidth={2}
            strokeScaleEnabled={false}
          />
          <Line
            points={[0, 0, 0, -8 * inverseScale * 3]}
            stroke="#16a34a"
            strokeWidth={2}
            strokeScaleEnabled={false}
          />
          <Circle
            x={0}
            y={0}
            radius={4 * inverseScale}
            fill="#ffffff"
            stroke="#0f172a"
            strokeWidth={1.8}
            strokeScaleEnabled={false}
          />
          <Text
            x={6 * inverseScale}
            y={4 * inverseScale}
            text="(0,0)"
            fontSize={11}
            fontFamily="Consolas, monospace"
            fill="#334155"
            scaleX={inverseScale}
            scaleY={inverseScale}
          />

          {partBBox && partBBox.width > 0 && (
            <>
              <Rect
                x={partBBox.minX}
                y={-partBBox.maxY}
                width={partBBox.width}
                height={partBBox.height}
                stroke="#94a3b8"
                strokeWidth={1}
                dash={[4, 4]}
                strokeScaleEnabled={false}
              />
              <Text
                x={partBBox.minX}
                y={-partBBox.maxY - 36 * inverseScale}
                text={`${partBBox.width.toFixed(2)} × ${partBBox.height.toFixed(2)} mm`}
                fontSize={11}
                fontFamily="Consolas, monospace"
                fill="#475569"
                scaleX={inverseScale}
                scaleY={inverseScale}
              />
            </>
          )}
        </Layer>

        {/* Layer 1: Raw DXF Contours */}
        {layers.rawDxf && (
          <Layer listening={false}>
            {sheetFramePath && (
              <>
                <Line
                  points={sheetFramePath.points}
                  closed
                  fill="rgba(14, 165, 233, 0.04)"
                  stroke="#0284c7"
                  strokeWidth={1.5}
                  dash={[8, 5]}
                  strokeScaleEnabled={false}
                />
                <Text
                  x={sheetFramePath.bbox.minX + 4 * inverseScale}
                  y={-sheetFramePath.bbox.maxY + 6 * inverseScale}
                  text={`板材外框 (不加工) ${sheetFramePath.bbox.width.toFixed(1)} × ${sheetFramePath.bbox.height.toFixed(1)} mm`}
                  fontSize={11}
                  fontStyle="bold"
                  fontFamily="Consolas, monospace"
                  fill="#0284c7"
                  scaleX={inverseScale}
                  scaleY={inverseScale}
                />
              </>
            )}

            {ignoredSmallPaths.map((dot) => (
              <Line
                key={`ign-${dot.id}`}
                points={dot.points}
                closed
                fill="rgba(168, 85, 247, 0.12)"
                stroke="#a855f7"
                strokeWidth={1.2}
                dash={[3, 3]}
                strokeScaleEnabled={false}
              />
            ))}

            {rawOuterPaths.map((loop) => (
              <Line
                key={loop.id}
                points={loop.points}
                closed
                fill="rgba(148, 163, 184, 0.14)"
                stroke="#374151"
                strokeWidth={2.2}
                lineJoin="round"
                strokeScaleEnabled={false}
              />
            ))}

            {rawHolePaths.map((loop) => (
              <Line
                key={loop.id}
                points={loop.points}
                closed
                fill="#f4f7fb"
                stroke="#374151"
                strokeWidth={2}
                lineJoin="round"
                strokeScaleEnabled={false}
              />
            ))}

            {rawOpenPaths.map((opPath) => (
              <Line
                key={opPath.id}
                points={opPath.points}
                closed={false}
                stroke="#7c3aed"
                strokeWidth={1.5}
                dash={[4, 3]}
                opacity={0.55}
                lineJoin="round"
                lineCap="round"
                strokeScaleEnabled={false}
              />
            ))}
          </Layer>
        )}

        {/* Dynamic Operation Toolpath Layers */}
        <Layer listening={false}>
          {dynamicOpLayers.map((opLayer) =>
            opLayer.visible ? (
              <Group key={opLayer.id}>
                {showRapidLinks &&
                  opLayer.rapidSegs.map((rSeg) => (
                    <Line
                      key={rSeg.id}
                      points={rSeg.points}
                      closed={false}
                      stroke="#f59e0b"
                      strokeWidth={1.2}
                      dash={[4, 4]}
                      opacity={0.72}
                      strokeScaleEnabled={false}
                    />
                  ))}

                {opLayer.cutSegs.map((seg) => (
                  <Line
                    key={seg.id}
                    points={seg.points}
                    closed={seg.closed}
                    stroke={opLayer.color}
                    strokeWidth={seg.isLead ? 2.3 : seg.isDrillPoint ? 2.4 : 2.0}
                    dash={opLayer.isDashed && !seg.isLead ? [7, 4] : undefined}
                    lineJoin="round"
                    lineCap="round"
                    strokeScaleEnabled={false}
                  />
                ))}

                {opLayer.leadEndpoints.map((pt) => (
                  <Circle
                    key={pt.id}
                    x={pt.x}
                    y={pt.y}
                    radius={3.3 * inverseScale}
                    fill={pt.isEntry ? opLayer.color : '#ffffff'}
                    stroke={opLayer.color}
                    strokeWidth={1.5}
                    strokeScaleEnabled={false}
                  />
                ))}
              </Group>
            ) : null
          )}
        </Layer>

        {/* Holding Tabs Markers */}
        {layers.tabs && (
          <Layer listening={false}>
            {tabMarkers.map((tab) => (
              <Group key={tab.id}>
                <Line
                  points={[tab.cx, tab.cy, tab.x, tab.y]}
                  stroke="#ca8a04"
                  strokeWidth={1.5}
                  dash={[2, 2]}
                  strokeScaleEnabled={false}
                />
                <Circle
                  x={tab.x}
                  y={tab.y}
                  radius={9 * inverseScale}
                  fill="rgba(250, 204, 21, 0.28)"
                  strokeScaleEnabled={false}
                />
                <Circle
                  x={tab.x}
                  y={tab.y}
                  radius={5.5 * inverseScale}
                  fill="#facc15"
                  stroke="#854d0e"
                  strokeWidth={1.8}
                  strokeScaleEnabled={false}
                />
                <Text
                  x={tab.x + (tab.outX * 14 + 6) * inverseScale}
                  y={tab.y + (tab.outY * 14 - 5) * inverseScale}
                  text={`TAB ${tab.width}×${tab.height}`}
                  fontSize={10}
                  fontStyle="bold"
                  fontFamily="Consolas, monospace"
                  fill="#854d0e"
                  scaleX={inverseScale}
                  scaleY={inverseScale}
                />
              </Group>
            ))}
          </Layer>
        )}

      </Stage>

      {/* Floating Zoom Controls */}
      <div className="acam-zoom-controls">
        <button
          type="button"
          className="acam-icon-btn"
          title="放大"
          aria-label="放大"
          onClick={() => zoomByFactor(1.25)}
        >
          <Plus size={19} />
        </button>
        <button
          type="button"
          className="acam-icon-btn"
          title="缩小"
          aria-label="缩小"
          onClick={() => zoomByFactor(0.8)}
        >
          <Minus size={19} />
        </button>
        <button
          type="button"
          className="acam-icon-btn"
          title="适应画布"
          aria-label="适应画布"
          onClick={() => fitToView()}
        >
          <Maximize2 size={17} />
        </button>
      </div>

      {/* Bottom-Left Live Coordinate & Grid Scale HUD */}
      <div className="acam-hud-coords acam-mono">
        <span className="acam-hud-item">
          <Crosshair size={14} />
          {cursorWorld ? (
            <>
              X: {cursorWorld.x.toFixed(2)} mm &nbsp; Y: {cursorWorld.y.toFixed(2)} mm
            </>
          ) : (
            '滚轮缩放 · 拖拽平移 · 支持点击或拖入 DXF 文件'
          )}
        </span>
        <span className="acam-hud-divider" />
        <span className="acam-hud-item">网格: {gridLines.step} mm</span>
        <span className="acam-hud-divider" />
        <span className="acam-hud-item">{Math.round(zoom * 10)}%</span>
      </div>

      {/* Empty State Overlay */}
      {isEmpty && (
        <div className="acam-empty-overlay">
          <div
            className="acam-empty-card"
            role="button"
            tabIndex={0}
            title="点击选择本地 .DXF 文件，或直接把文件拖到这里"
            onClick={onRequestUpload}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                onRequestUpload()
              }
            }}
          >
            <div className="acam-empty-icon-ring">
              <Upload size={38} className="acam-empty-icon" />
            </div>
            <h3>点击选择 或 拖拽 .DXF 图纸到此处</h3>
            <p>松手或选好文件后，立即按默认工艺自动生成最短刀路与 NC 程序</p>
            <span className="acam-empty-upload-btn">
              <Upload size={17} />
              <span>选择 DXF 文件上传</span>
            </span>
          </div>
        </div>
      )}

      {/* Drag-Over Dropzone Overlay */}
      {isDraggingFile && (
        <div className="acam-drop-overlay">
          <div className="acam-drop-box">
            <Upload size={40} />
            <span>松开鼠标导入 DXF 轮廓</span>
          </div>
        </div>
      )}
    </div>
  )
}

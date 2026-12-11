import { Button, Empty } from 'antd'
import { Focus, Minus, Plus } from 'lucide-react'
import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { roundRadii, type AttachmentHandle } from './attachmentGeometry'
import type { Background, Box, EditTab, ImageEditOptions, Point, ProcessedArtwork } from './types'

const fit = { x: 0, y: 0, zoom: 1 }
const noPoint = { x: 0, y: 0 }
type DragKind = 'pan' | 'hole' | 'background' | 'artwork'
type Drag = { kind: DragKind; id: number; start: Point; original: Point; next: Point }
type Props = {
  tab: EditTab; artworkUrl?: string; backgroundUrl?: string; options: ImageEditOptions;
  output?: ProcessedArtwork; background: Background; onHole: (point: Point) => void;
  attachmentEditing: boolean; holeHandle?: AttachmentHandle; positionHole: (point: Point) => AttachmentHandle; onSelectHole: () => void;
  onBackgroundMove: (point: Point) => void; onArtworkMove: (point: Point) => void;
}

function svgPoint(element: SVGGraphicsElement | null, x: number, y: number) {
  const matrix = element?.getScreenCTM?.()
  return matrix ? new DOMPoint(x, y).matrixTransform(matrix.inverse()) : undefined
}

export default function ImageEditCanvas({ tab, artworkUrl, backgroundUrl, options, output, background, attachmentEditing, holeHandle, positionHole, onSelectHole, onHole, onBackgroundMove, onArtworkMove }: Props) {
  const svg = useRef<SVGSVGElement>(null)
  const content = useRef<SVGGElement>(null)
  const space = useRef(false)
  const gesture = useRef<Drag | null>(null)
  const dragFrame = useRef<number | null>(null)
  const [drag, setDrag] = useState<Drag | null>(null)
  const [view, setView] = useState(fit)
  const id = useId()
  const box: Box = output?.viewBox ?? [0, 0, Math.max(0.001, options.widthMm), Math.max(0.001, options.heightMm)]
  const [left, top, width, height] = box
  const { inner, outer } = roundRadii(options)
  const attachmentMargin = tab === 'holes' ? Math.max(inner + outer, options.standeeStepHeightMm + 1) : 0
  const boundsMargin = Math.max(attachmentMargin, Math.max(width, height) * 0.045)
  const center = { x: left + width / 2, y: top + height / 2 }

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

  function begin(event: PointerEvent<SVGElement>, requested?: DragKind) {
    const pan = event.button === 1 || (event.button === 0 && (space.current || (!requested && tab !== 'background')))
    if (!pan && event.button !== 0) return
    const kind = pan ? 'pan' : requested ?? 'background'
    if (kind === 'background' && !backgroundUrl) return
    const start = svgPoint(pan ? svg.current : content.current, event.clientX, event.clientY)
    if (!start) return
    const original = kind === 'pan' ? view : kind === 'hole' ? holeHandle ?? noPoint : kind === 'artwork'
      ? { x: options.imageOffsetXMm, y: options.imageOffsetYMm } : background
    event.stopPropagation()
    event.preventDefault()
    if (kind === 'hole') {
      onSelectHole()
      event.currentTarget.focus({ preventScroll: true })
    } else svg.current?.focus({ preventScroll: true })
    svg.current?.setPointerCapture?.(event.pointerId)
    const next = { kind, id: event.pointerId, start, original, next: original }
    gesture.current = next
    setDrag(next)
  }

  function move(event: PointerEvent<SVGSVGElement>) {
    const current = gesture.current
    if (!current || current.id !== event.pointerId) return
    const pointer = svgPoint(current.kind === 'pan' ? svg.current : content.current, event.clientX, event.clientY)
    if (!pointer) return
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
    const next = current.kind === 'hole' ? positionHole(current.next) : current.next
    const point = { x: Number(next.x.toFixed(3)), y: Number(next.y.toFixed(3)) }
    if (!commit || Math.hypot(point.x - current.original.x, point.y - current.original.y) < 0.005) return
    if (current.kind === 'hole') onHole(point)
    if (current.kind === 'background') onBackgroundMove(point)
    if (current.kind === 'artwork') onArtworkMove(point)
  }

  const whiteOnly = tab === 'whiteInk'
  const placement: Box = output?.placement ?? [0, 0, options.widthMm, options.heightMm]
  const [artX, artY, artWidth, artHeight] = placement
  const artDelta = drag?.kind === 'artwork' ? { x: drag.next.x - drag.original.x, y: drag.next.y - drag.original.y } : noPoint
  const cutlineIndex = output && output.strokes.length > 1 ? 1 : 0
  const cutline = (attachmentEditing && output?.baseOutline) || output?.strokes[cutlineIndex]?.path
  const artworkClip = (attachmentEditing && output?.baseClip) || output?.artworkClip
  const bg = drag?.kind === 'background' ? drag.next : background
  const hole = drag?.kind === 'hole' ? positionHole(drag.next) : holeHandle
  const canMoveArtwork = tab === 'canvas' && !!output && options.outlineShape !== 'customize'
  const coords = { x: left, y: top, width, height }
  const colorLayer = background.mode === 'gradient' ? `url(#${id}-gradient)` : background.color

  function moveHoleByKey(event: KeyboardEvent<SVGElement>) {
    const offset: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }
    const direction = offset[event.key]
    if (!direction || !hole) return
    event.preventDefault()
    event.stopPropagation()
    if (options.mode === 'standee' && direction[1]) return
    const step = event.shiftKey ? 1 : 0.1
    const next = positionHole({ x: hole.x + direction[0] * step, y: hole.y + direction[1] * step })
    onSelectHole()
    onHole({ x: Number(next.x.toFixed(3)), y: Number(next.y.toFixed(3)) })
  }

  return <div className="order-image-stage" data-white-ink={whiteOnly}>
    {artworkUrl ? <>
      <svg ref={svg} tabIndex={0} role="img" aria-label={whiteOnly ? '白墨画布' : '图稿 SVG 画布'}
        className={drag ? `order-image-svg is-${drag.kind}` : 'order-image-svg'}
        viewBox={[left - boundsMargin, top - boundsMargin, width + 2 * boundsMargin, height + 2 * boundsMargin].join(' ')}
        onPointerDown={event => begin(event)} onPointerMove={move} onPointerUp={event => finish(event, true)}
        onPointerCancel={event => finish(event, false)} onLostPointerCapture={event => finish(event, false)}
        onKeyDown={event => { if (event.code === 'Space') { event.preventDefault(); space.current = true } }}
        onKeyUp={event => { if (event.code === 'Space') space.current = false }}
        onBlur={() => { space.current = false }} onDoubleClick={() => setView(fit)}>
        <title>滚轮缩放 · 拖动平移 · 双击适应画布</title>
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
          {tab === 'holes' && options.mode !== 'outline' && hole && <g transform={`translate(${hole.x} ${hole.y})`}
            className="order-image-draggable" role="button" tabIndex={0} aria-label={options.mode === 'roundHole' ? '拖动圆孔' : '拖动插口'}
            onPointerDown={event => begin(event, 'hole')} onKeyDown={moveHoleByKey}>
            <title>{options.mode === 'standee' ? '横向拖动插口，使其吸附到轮廓底部' : '沿轮廓拖动圆孔'}。方向键移动 0.1 mm，Shift + 方向键移动 1 mm。</title>
            {options.mode === 'roundHole' ? <>
              <circle className="order-image-attachment-hit" r={Math.max(outer, 3)} />
              {attachmentEditing && <><circle className="order-image-attachment-outline" r={outer} /><circle className="order-image-attachment-outline" r={inner} /></>}
            </> : <>
              <path className="order-image-attachment-hit" d={hole.path} />
              {attachmentEditing && <path className="order-image-attachment-outline" d={hole.path} />}
            </>}
          </g>}
        </g>
      </svg>
      <div className="order-image-zoom">
        <Button size="small" aria-label="缩小画布" icon={<Minus size={14} />} onClick={() => zoomBy(1 / 1.25, center)} />
        <span>{Math.round(view.zoom * 100)}%</span>
        <Button size="small" aria-label="放大画布" icon={<Plus size={14} />} onClick={() => zoomBy(1.25, center)} />
        <Button size="small" aria-label="适应画布" icon={<Focus size={14} />} onClick={() => setView(fit)} />
      </div>
    </> : <Empty description={<>导入图稿开始编辑<br /><span>PNG、JPEG、WebP、PSD、PDF、AI</span></>} />}
  </div>
}

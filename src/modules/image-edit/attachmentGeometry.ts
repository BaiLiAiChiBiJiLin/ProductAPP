import type { Box, Contour, ImageEditOptions, Point, RoundHoleItem } from './types'

export const roundPreset = { holeDiameterMm: 3, holeOuterDiameterMm: 7, holeEdgeClearanceMm: 2 }
export const standeePreset = { standeeWidthMm: 15.6, standeeHeightMm: 5.5, standeeStepHeightMm: 4, holeEdgeClearanceMm: 2 }
export const positionPresets = [
  { label: '顶部', value: 'top' },
  { label: '顶部居中', value: 'topCenter' },
  { label: '底部居中', value: 'bottomCenter' },
] as const
export type HolePositionPreset = typeof positionPresets[number]['value']

export type AttachmentHandle = Point & {
  id?: string
  inner?: number
  outer?: number
  insideOutline?: boolean
  path?: string
}

export function holeRadii(hole: Pick<RoundHoleItem, 'diameterMm' | 'outerDiameterMm' | 'edgeClearanceMm'>) {
  const inner = hole.diameterMm / 2
  const outer = hole.outerDiameterMm === null ? inner + hole.edgeClearanceMm : hole.outerDiameterMm / 2
  return { inner, outer: Math.max(inner, outer) }
}

export function roundRadii(options: ImageEditOptions) {
  return holeRadii({
    diameterMm: options.holeDiameterMm,
    outerDiameterMm: options.holeOuterDiameterMm,
    edgeClearanceMm: options.holeEdgeClearanceMm,
  })
}

type Edge = { ax: number; ay: number; bx: number; by: number }

function ringEdges(ring: [number, number][]): Edge[] {
  return ring.slice(1).map(([bx, by], index) => ({ ax: ring[index][0], ay: ring[index][1], bx, by }))
}

function boundaryAt(edges: Edge[], requested: Point) {
  let inside = false
  let distance = Infinity
  let nearest = requested
  for (const { ax, ay, bx, by } of edges) {
    const dx = bx - ax
    const dy = by - ay
    if ((ay > requested.y) !== (by > requested.y) && requested.x < ax + dx * (requested.y - ay) / dy) inside = !inside
    const length = dx * dx + dy * dy
    const t = length ? Math.max(0, Math.min(1, ((requested.x - ax) * dx + (requested.y - ay) * dy) / length)) : 0
    const x = ax + t * dx
    const y = ay + t * dy
    const candidate = Math.hypot(requested.x - x, requested.y - y)
    if (candidate < distance) {
      distance = candidate
      nearest = { x, y }
    }
  }
  return { inside, distance, nearest }
}

function positionRound(requested: Point, inner: number, { inside, distance, nearest }: ReturnType<typeof boundaryAt>, insideLimit = Infinity): Point {
  const limit = inside ? insideLimit : inner
  if (!Number.isFinite(distance) || distance <= limit + 1e-7) return requested
  const ratio = limit / distance
  return { x: nearest.x + (requested.x - nearest.x) * ratio, y: nearest.y + (requested.y - nearest.y) * ratio }
}

// The base geometry comes from the SDK before any attachments are fused.
export function attachmentGeometry(geometry: Contour) {
  const edges = geometry.flatMap(polygon => polygon.flatMap(ringEdges))
  const exterior = geometry.flatMap(polygon => ringEdges(polygon[0]))
  const bounds = exterior.reduce((bounds, { ax, ay, bx, by }) => ({
    left: Math.min(bounds.left, ax, bx), right: Math.max(bounds.right, ax, bx),
    top: Math.min(bounds.top, ay, by), bottom: Math.max(bounds.bottom, ay, by),
  }), { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity })
  const vertices = [...new Set(exterior.map(edge => edge.ax))].sort((a, b) => a - b)
  const sorted = [...exterior].sort((a, b) => Math.min(a.ax, a.bx) - Math.min(b.ax, b.bx))

  function bottomContact(left: number, right: number) {
    const samples = new Set(vertices.filter(x => x >= left && x <= right))
    for (let index = 0; index <= 16; index += 1) samples.add(left + (right - left) * index / 16)
    const active = new Set<Edge>()
    let cursor = 0
    let contact = Infinity
    for (const x of [...samples].sort((a, b) => a - b)) {
      while (cursor < sorted.length && Math.min(sorted[cursor].ax, sorted[cursor].bx) <= x) active.add(sorted[cursor++])
      let bottom = -Infinity
      for (const edge of active) {
        const { ax, ay, bx, by } = edge
        if (Math.max(ax, bx) < x) active.delete(edge)
        else bottom = Math.max(bottom, ax === bx ? Math.max(ay, by) : ay + (by - ay) * (x - ax) / (bx - ax))
      }
      if (Number.isFinite(bottom)) contact = Math.min(contact, bottom)
    }
    return contact
  }

  return {
    centeredRoundHole(fromBottom: boolean): Point | undefined {
      const x = (bounds.left + bounds.right) / 2
      const pick = fromBottom ? Math.max : Math.min
      let y = fromBottom ? -Infinity : Infinity
      for (const { ax, ay, bx, by } of exterior) {
        if (x < Math.min(ax, bx) || x > Math.max(ax, bx)) continue
        const crossing = ax === bx ? pick(ay, by) : ay + (by - ay) * (x - ax) / (bx - ax)
        y = pick(y, crossing)
      }
      return Number.isFinite(y) ? { x, y } : undefined
    },
    positionRoundHole(hole: Pick<RoundHoleItem, 'diameterMm' | 'outerDiameterMm' | 'edgeClearanceMm'>, requested: Point, alongEdge = false): AttachmentHandle {
      const { inner, outer } = holeRadii(hole)
      const boundary = boundaryAt(edges, requested)
      const pt = positionRound(requested, inner, boundary, alongEdge ? outer : Infinity)
      return { ...pt, inner, outer, insideOutline: !alongEdge && boundary.inside && boundary.distance > outer + 1e-7 }
    },
    position(options: ImageEditOptions, requested: Point): AttachmentHandle {
      if (options.mode !== 'standee') {
        const { inner, outer } = roundRadii(options)
        return { ...positionRound(requested, inner, boundaryAt(edges, requested)), inner, outer }
      }
      const { left, right, bottom } = bounds
      const half = options.standeeWidthMm / 2
      const shoulder = half + options.holeEdgeClearanceMm
      const step = options.standeeStepHeightMm
      const minimum = Math.max(options.standeeHeightMm, step + 4)
      let height = minimum
      let { x, y } = requested
      if (exterior.length) {
        const min = left + shoulder
        const max = right - shoulder
        x = min <= max ? Math.max(min, Math.min(max, x)) : (left + right) / 2
        let contact = bottomContact(x - shoulder, x + shoulder)
        if (!Number.isFinite(contact)) {
          const positions = vertices.flatMap(vertex => [vertex - shoulder + 0.2, vertex + shoulder - 0.2])
            .filter(position => position >= min && position <= max)
            .sort((a, b) => Math.abs(a - x) - Math.abs(b - x))
          for (const position of positions) {
            contact = bottomContact(position - shoulder, position + shoulder)
            if (Number.isFinite(contact)) { x = position; break }
          }
        }
        height = Math.max(minimum, bottom + step - (Number.isFinite(contact) ? contact : bounds.top) + Math.min(1, options.holeEdgeClearanceMm))
        y = bottom + step - height / 2
      }
      return { x, y, path: standeePath(half, shoulder, height, step) }
    },
  }
}

function standeePath(half: number, shoulder: number, height: number, step: number) {
  const top = -height / 2
  const bottom = height / 2
  const ledge = bottom - step
  const radius = Math.min(2, Math.max(0, half), step, Math.max(0, shoulder - half))
  return `M ${-shoulder} ${top} H ${shoulder} V ${ledge - radius} Q ${shoulder} ${ledge} ${shoulder - radius} ${ledge}
    H ${half} V ${bottom - radius} Q ${half} ${bottom} ${half - radius} ${bottom}
    H ${-half + radius} Q ${-half} ${bottom} ${-half} ${bottom - radius}
    V ${ledge} H ${-shoulder + radius} Q ${-shoulder} ${ledge} ${-shoulder} ${ledge - radius} Z`
}

export function positionPreset(options: ImageEditOptions, ratio: number, placement?: Box): Point {
  const [x, y, width, height] = placement ?? [0, 0, options.widthMm, options.heightMm]
  return { x: x + width / 2, y: y + height * ratio }
}

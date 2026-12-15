import { Clipper, FillRule, PointInPolygonResult, Path64, Paths64, Point64 } from 'clipper2-js'
import { attachmentGeometry } from './attachmentGeometry'
import type { Contour, ImageEditOptions, Point, RoundHoleItem } from './types'

export type ContourEditTool = 'view' | 'vertex' | 'smooth'

export type VertexRef = {
  polyIndex: number
  ringIndex: number
  vertexIndex: number
}

export type EdgeHit = {
  polyIndex: number
  ringIndex: number
  edgeIndex: number
  point: Point
  distance: number
}

export type CubicSpan = {
  p1: [number, number]
  cp1: [number, number]
  cp2: [number, number]
  p2: [number, number]
}

const EPS = 1e-6

function roundCoord(value: number) {
  return Number(value.toFixed(4))
}

export function openRing(ring: [number, number][]): [number, number][] {
  if (ring.length <= 1) return ring.map(([x, y]) => [x, y])
  const first = ring[0]
  const last = ring[ring.length - 1]
  const closed = Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-5
  const slice = closed ? ring.slice(0, -1) : ring
  return slice.map(([x, y]) => [x, y])
}

export function closeRing(points: [number, number][]): [number, number][] {
  if (points.length === 0) return []
  const cleaned: [number, number][] = points.map(([x, y]) => [roundCoord(x), roundCoord(y)])
  cleaned.push([cleaned[0][0], cleaned[0][1]])
  return cleaned
}

export function cloneContour(contour: Contour): Contour {
  return contour.map(poly => poly.map(ring => ring.map(([x, y]) => [x, y])))
}

function clampVector(dx: number, dy: number, maxLen: number): [number, number] {
  const len = Math.hypot(dx, dy)
  if (len <= maxLen || len <= EPS) return [dx, dy]
  const scale = maxLen / len
  return [dx * scale, dy * scale]
}

/**
 * Compute smooth closed Catmull-Rom cubic Bezier spans for a ring of control nodes.
 * Tangent lengths are clamped to <= 42% of each span length to prevent loops/overshoots.
 */
export function ringCubicSpans(pts: [number, number][]): CubicSpan[] {
  const n = pts.length
  if (n < 3) return []
  const spans: CubicSpan[] = new Array(n)
  for (let i = 0; i < n; i += 1) {
    const p0 = pts[(i - 1 + n) % n]
    const p1 = pts[i]
    const p2 = pts[(i + 1) % n]
    const p3 = pts[(i + 2) % n]
    const segLen = Math.hypot(p2[0] - p1[0], p2[1] - p1[1])
    const maxHandle = segLen * 0.42
    const [t1x, t1y] = clampVector((p2[0] - p0[0]) / 6, (p2[1] - p0[1]) / 6, maxHandle)
    const [t2x, t2y] = clampVector((p3[0] - p1[0]) / 6, (p3[1] - p1[1]) / 6, maxHandle)
    spans[i] = {
      p1,
      cp1: [roundCoord(p1[0] + t1x), roundCoord(p1[1] + t1y)],
      cp2: [roundCoord(p2[0] - t2x), roundCoord(p2[1] - t2y)],
      p2,
    }
  }
  return spans
}

/** Render a contour as a silky smooth closed cubic Bezier SVG path (`M ... C ... Z`). */
export function contourToSvgPath(contour: Contour): string {
  const parts: string[] = []
  for (const poly of contour) {
    for (const ring of poly) {
      const pts = openRing(ring)
      if (pts.length < 3) continue
      const spans = ringCubicSpans(pts)
      parts.push(`M ${pts[0][0]} ${pts[0][1]}`)
      for (const { cp1, cp2, p2 } of spans) {
        parts.push(`C ${cp1[0]} ${cp1[1]} ${cp2[0]} ${cp2[1]} ${p2[0]} ${p2[1]}`)
      }
      parts.push('Z')
    }
  }
  return parts.join(' ')
}

function evalCubic(span: CubicSpan, t: number): [number, number] {
  const u = 1 - t
  const u2 = u * u
  const t2 = t * t
  const a = u2 * u
  const b = 3 * u2 * t
  const c = 3 * u * t2
  const d = t2 * t
  return [
    a * span.p1[0] + b * span.cp1[0] + c * span.cp2[0] + d * span.p2[0],
    a * span.p1[1] + b * span.cp1[1] + c * span.cp2[1] + d * span.p2[1],
  ]
}

function mergeCloseNodes(pts: [number, number][], minSpacing: number): [number, number][] {
  if (pts.length <= 4) return pts
  const out: [number, number][] = [pts[0]]
  for (let i = 1; i < pts.length; i += 1) {
    const prev = out[out.length - 1]
    const cur = pts[i]
    if (Math.hypot(cur[0] - prev[0], cur[1] - prev[1]) >= minSpacing || out.length + (pts.length - i) <= 4) {
      out.push(cur)
    }
  }
  if (out.length > 4 && Math.hypot(out[0][0] - out[out.length - 1][0], out[0][1] - out[out.length - 1][1]) < minSpacing) {
    out.pop()
  }
  return out
}

function segmentsIntersect(
  a: [number, number],
  b: [number, number],
  c: [number, number],
  d: [number, number],
): [number, number] | null {
  const rX = b[0] - a[0]
  const rY = b[1] - a[1]
  const sX = d[0] - c[0]
  const sY = d[1] - c[1]
  const denom = rX * sY - rY * sX
  if (Math.abs(denom) < 1e-9) return null
  const qpX = c[0] - a[0]
  const qpY = c[1] - a[1]
  const t = (qpX * sY - qpY * sX) / denom
  const u = (qpX * rY - qpY * rX) / denom
  if (t > 1e-4 && t < 1 - 1e-4 && u > 1e-4 && u < 1 - 1e-4) {
    return [a[0] + t * rX, a[1] + t * rY]
  }
  return null
}

/** Remove small local self-intersection loops (pinched ears) up to `maxLoopVertices`. */
export function removeSmallSelfIntersections(ring: [number, number][], maxLoopVertices = 18): [number, number][] {
  let pts = openRing(ring)
  if (pts.length < 6) return closeRing(pts)
  let changed = true
  let guard = 0
  while (changed && guard < 12 && pts.length >= 6) {
    changed = false
    guard += 1
    const n = pts.length
    outer: for (let i = 0; i < n; i += 1) {
      const a = pts[i]
      const b = pts[(i + 1) % n]
      const maxSpan = Math.min(maxLoopVertices, Math.floor(n / 2) - 1)
      for (let span = 2; span <= maxSpan; span += 1) {
        const j = (i + span) % n
        const c = pts[j]
        const d = pts[(j + 1) % n]
        const hit = segmentsIntersect(a, b, c, d)
        if (hit) {
          const next: [number, number][] = []
          for (let k = 0; k < n; k += 1) {
            const offset = (k - i + n) % n
            if (offset === 0) {
              next.push(pts[k])
              next.push(hit)
            } else if (offset > span) {
              next.push(pts[k])
            }
          }
          if (next.length >= 3) {
            pts = next
            changed = true
            break outer
          }
        }
      }
    }
  }
  return closeRing(pts)
}

function perpendicularDistance(p: [number, number], a: [number, number], b: [number, number]) {
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  const lenSq = dx * dx + dy * dy
  if (lenSq <= EPS) return Math.hypot(p[0] - a[0], p[1] - a[1])
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq))
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy))
}

function rdpOpen(pts: [number, number][], tolerance: number): [number, number][] {
  if (pts.length <= 2) return pts
  let maxDist = -1
  let split = 0
  const first = pts[0]
  const last = pts[pts.length - 1]
  for (let i = 1; i < pts.length - 1; i += 1) {
    const d = perpendicularDistance(pts[i], first, last)
    if (d > maxDist) {
      maxDist = d
      split = i
    }
  }
  if (maxDist > tolerance) {
    const left = rdpOpen(pts.slice(0, split + 1), tolerance)
    const right = rdpOpen(pts.slice(split), tolerance)
    return [...left.slice(0, -1), ...right]
  }
  return [first, last]
}

export function simplifyContour(contour: Contour, toleranceMm = 0.45): Contour {
  if (toleranceMm <= 0) return contour
  return contour.map(poly => poly.map(ring => {
    const pts = openRing(ring)
    if (pts.length <= 6) return ring
    let farIndex = 1
    let maxDist = -1
    for (let i = 1; i < pts.length; i += 1) {
      const d = Math.hypot(pts[i][0] - pts[0][0], pts[i][1] - pts[0][1])
      if (d > maxDist) {
        maxDist = d
        farIndex = i
      }
    }
    const firstHalf = rdpOpen(pts.slice(0, farIndex + 1), toleranceMm)
    const secondHalf = rdpOpen([...pts.slice(farIndex), pts[0]], toleranceMm)
    const combined = [...firstHalf.slice(0, -1), ...secondHalf.slice(0, -1)]
    return combined.length >= 3 ? closeRing(combined) : ring
  }))
}

/**
 * Losslessly clean only redundant near-collinear micro-vertices (<= 0.08 mm deviation)
 * without altering the contour shape or forcing a low node cap.
 */
export function extractControlNodes(contour: Contour): Contour {
  return contour.map(poly => poly.map(ring => {
    const pts = openRing(removeSmallSelfIntersections(ring))
    if (pts.length <= 8) return closeRing(pts)
    const simplified = openRing(simplifyContour([[closeRing(pts)]], 0.08)[0][0])
    const cleaned = mergeCloseNodes(simplified, 0.25)
    return closeRing(cleaned.length >= 3 ? cleaned : pts)
  }))
}

type RingPoint = [number, number]

function isMainNode(points: RingPoint[], index: number, scale: number) {
  const n = points.length
  const point = points[index]
  const before = points[(index + n - 1) % n]
  const after = points[(index + 1) % n]
  const chord = Math.hypot(after[0] - before[0], after[1] - before[1])
  if (chord < scale) return false
  const incoming = Math.hypot(point[0] - before[0], point[1] - before[1])
  const outgoing = Math.hypot(after[0] - point[0], after[1] - point[1])
  if (perpendicularDistance(point, before, after) < scale * 0.42) return false
  if (chord >= 0.65 * (incoming + outgoing)) return true
  // Preserve a narrow tip or notch when both sides continue away from it.
  // A repeated sawtooth returns to the same level within the next two nodes.
  const normalX = (before[1] - after[1]) / chord
  const normalY = (after[0] - before[0]) / chord
  const side = ([x, y]: RingPoint) => (x - point[0]) * normalX + (y - point[1]) * normalY
  const direction = Math.sign(side(before))
  return side(points[(index + n - 2) % n]) * direction >= scale
    && side(points[(index + 2) % n]) * direction >= scale
}

function fairContour(
  contour: Contour,
  scale: number,
  weight: (point: RingPoint) => number,
  safeBaseContour?: Contour,
  outlineOffsetMm = 2,
): Contour {
  const safeFloor = buildSafeFloorPaths64(safeBaseContour, outlineOffsetMm)
  let changed = false
  const result: Contour = contour.map(poly => poly.map((ring, ringIndex): RingPoint[] => {
    const points = openRing(ring)
    if (points.length < 4) return ring
    const weights = points.map((point, index) => isMainNode(points, index, scale) ? 0 : weight(point))
    if (!weights.some(Boolean)) return ring
    let working = points
    // Alternate smoothing and inflation to damp short waves without
    // repeatedly shrinking a clean arc. Keep the existing node indices.
    for (const strength of [0.48, -0.5, 0.48, -0.5, 0.48, -0.5]) {
      working = working.map((point, index) => {
        if (!weights[index]) return point
        const before = working[(index + working.length - 1) % working.length]
        const after = working[(index + 1) % working.length]
        const dx = after[0] - before[0]
        const dy = after[1] - before[1]
        const chord = Math.hypot(dx, dy)
        if (chord < EPS) return point
        const distance = ((point[1] - before[1]) * dx - (point[0] - before[0]) * dy) / chord
        const correction = distance * strength * weights[index] * Math.min(1, scale * 3 / chord)
        return [point[0] + correction * dy / chord, point[1] - correction * dx / chord]
      })
    }
    if (ringIndex === 0 && safeFloor) {
      working = working.map((point, index) => {
        const original = points[index]
        if (!weights[index]) return original
        const toClipper = ([x, y]: RingPoint) => new Point64(Math.round(x * CLIPPER_SCALE), Math.round(y * CLIPPER_SCALE))
        const candidate = toClipper(point)
        return safeFloor.some(floor => Clipper.pointInPolygon(candidate, floor) === PointInPolygonResult.IsInside)
          ? original : point
      })
    }
    const next = working.map(([x, y], index): RingPoint => {
      const original = points[index]
      return Math.hypot(x - original[0], y - original[1]) > 0.0001
        ? [roundCoord(x), roundCoord(y)] : original
    })
    if (next.every((point, index) => point === points[index])) return ring
    changed = true
    return [...next, [next[0][0], next[0][1]]]
  }))
  return changed ? result : contour
}

export function smoothContour(
  contour: Contour,
  scaleMm = 1.35,
  safeBaseContour?: Contour,
  outlineOffsetMm = 2,
): Contour {
  return fairContour(contour, Math.max(0.35, scaleMm), () => 1, safeBaseContour, outlineOffsetMm)
}

export function applySmoothBrush(
  contour: Contour,
  center: Point,
  radiusMm: number,
  strength = 0.88,
  safeBaseContour?: Contour,
  outlineOffsetMm = 2,
): Contour {
  if (radiusMm <= 0 || strength <= 0) return contour
  return fairContour(contour, Math.min(1.35, radiusMm * 0.5), ([x, y]) => {
    const distance = Math.hypot(x - center.x, y - center.y) / radiusMm
    return Math.max(0, 1 - distance * distance) ** 1.35 * Math.min(1, strength)
  }, safeBaseContour, outlineOffsetMm)
}

export function moveVertex(contour: Contour, ref: VertexRef, point: Point): Contour {
  return contour.map((poly, pi) => pi !== ref.polyIndex ? poly : poly.map((ring, ri) => {
    if (ri !== ref.ringIndex) return ring
    const pts = openRing(ring)
    if (ref.vertexIndex < 0 || ref.vertexIndex >= pts.length) return ring
    pts[ref.vertexIndex] = [roundCoord(point.x), roundCoord(point.y)]
    return closeRing(pts)
  }))
}

export function insertVertexOnEdge(contour: Contour, polyIndex: number, ringIndex: number, edgeIndex: number, point: Point): Contour {
  return contour.map((poly, pi) => pi !== polyIndex ? poly : poly.map((ring, ri) => {
    if (ri !== ringIndex) return ring
    const pts = openRing(ring)
    if (pts.length < 3 || edgeIndex < 0 || edgeIndex >= pts.length) return ring
    pts.splice(edgeIndex + 1, 0, [roundCoord(point.x), roundCoord(point.y)])
    return closeRing(pts)
  }))
}

export function deleteVertex(contour: Contour, ref: VertexRef): Contour {
  return deleteVertices(contour, [ref])
}

/** Batch-delete selected vertices while keeping at least 3 vertices in each ring. */
export function deleteVertices(contour: Contour, refs: VertexRef[]): Contour {
  if (!refs.length) return contour
  return contour.map((poly, pi) => poly.map((ring, ri) => {
    const indices = refs
      .filter(ref => ref.polyIndex === pi && ref.ringIndex === ri)
      .map(ref => ref.vertexIndex)
    if (!indices.length) return ring
    const toRemove = new Set(indices)
    const pts = openRing(ring)
    if (pts.length <= 3) return ring
    const kept: [number, number][] = []
    for (let i = 0; i < pts.length; i += 1) {
      if (!toRemove.has(i) || kept.length + (pts.length - i) <= 3) {
        kept.push(pts[i])
      }
    }
    return kept.length >= 3 ? closeRing(kept) : ring
  }))
}

/** Find nearest point along the actual smooth cubic Bezier curve so clicking anywhere on the curve inserts cleanly. */
export function findNearestEdge(contour: Contour, point: Point, maxDistanceMm: number): EdgeHit | null {
  let best: EdgeHit | null = null
  const samples = 12
  for (let pi = 0; pi < contour.length; pi += 1) {
    const poly = contour[pi]
    for (let ri = 0; ri < poly.length; ri += 1) {
      const pts = openRing(poly[ri])
      const spans = ringCubicSpans(pts)
      for (let i = 0; i < spans.length; i += 1) {
        const span = spans[i]
        let prev = span.p1
        for (let s = 1; s <= samples; s += 1) {
          const cur = s === samples ? span.p2 : evalCubic(span, s / samples)
          const dx = cur[0] - prev[0]
          const dy = cur[1] - prev[1]
          const lenSq = dx * dx + dy * dy
          const t = lenSq > EPS ? Math.max(0, Math.min(1, ((point.x - prev[0]) * dx + (point.y - prev[1]) * dy) / lenSq)) : 0
          const px = prev[0] + t * dx
          const py = prev[1] + t * dy
          const distance = Math.hypot(point.x - px, point.y - py)
          if (distance <= maxDistanceMm && (!best || distance < best.distance)) {
            best = { polyIndex: pi, ringIndex: ri, edgeIndex: i, point: { x: roundCoord(px), y: roundCoord(py) }, distance }
          }
          prev = cur
        }
      }
    }
  }
  return best
}

export function contourVertexCount(contour: Contour): number {
  let count = 0
  for (const poly of contour) {
    for (const ring of poly) {
      count += openRing(ring).length
    }
  }
  return count
}

const CLIPPER_SCALE = 10000

function buildSafeFloorPaths64(safeBaseContour?: Contour, outlineOffsetMm = 2): Paths64 | null {
  if (!safeBaseContour?.length) return null
  const slack = outlineOffsetMm > 0.2 ? Math.min(0.12, outlineOffsetMm * 0.08) : 0
  const rawPaths = new Paths64()

  for (const poly of safeBaseContour) {
    const ext = poly[0]
    if (!ext) continue
    const pts = openRing(ext)
    if (pts.length < 3) continue
    let p64 = toPath64(pts)
    if (!Clipper.isPositive(p64)) p64 = Clipper.reversePath(p64)
    if (slack <= 1e-4) {
      rawPaths.push(p64)
      continue
    }
    const work = p64.map(pt => [pt.x / CLIPPER_SCALE, pt.y / CLIPPER_SCALE] as [number, number])
    const n = work.length
    const normals: [number, number][] = new Array(n)
    for (let i = 0; i < n; i += 1) {
      const a = work[i]
      const b = work[(i + 1) % n]
      const dx = b[0] - a[0]
      const dy = b[1] - a[1]
      const len = Math.hypot(dx, dy)
      // Inward normal for Clipper-positive path is (-dy/len, dx/len)
      normals[i] = len > EPS ? [-dy / len, dx / len] : [0, 0]
    }
    const insetPts: [number, number][] = []
    for (let i = 0; i < n; i += 1) {
      const v = work[i]
      const nPrev = normals[(i - 1 + n) % n]
      const nCurr = normals[i]
      let bx = nPrev[0] + nCurr[0]
      let by = nPrev[1] + nCurr[1]
      const bLen = Math.hypot(bx, by)
      if (bLen > EPS) {
        bx /= bLen
        by /= bLen
        const cosHalf = Math.max(0.5, bx * nCurr[0] + by * nCurr[1])
        const miter = Math.min(slack * 1.4, slack / cosHalf)
        insetPts.push([v[0] + bx * miter, v[1] + by * miter])
      } else {
        insetPts.push([v[0] + nCurr[0] * slack, v[1] + nCurr[1] * slack])
      }
    }
    let inset64 = toPath64(insetPts)
    if (inset64.length >= 3) {
      if (!Clipper.isPositive(inset64)) inset64 = Clipper.reversePath(inset64)
      rawPaths.push(inset64)
    } else {
      rawPaths.push(p64)
    }
  }

  if (rawPaths.length === 0) return null
  const cleaned = Clipper.Union(rawPaths, undefined, FillRule.Positive)
  return cleaned.length > 0 ? cleaned : rawPaths
}

function toPath64(pts: [number, number][]): Path64 {
  const path = new Path64()
  for (const [x, y] of pts) {
    path.push(new Point64(Math.round(x * CLIPPER_SCALE), Math.round(y * CLIPPER_SCALE)))
  }
  return path
}

function circlePath64(cx: number, cy: number, radius: number, segments = 40): Path64 {
  const path = new Path64()
  for (let i = 0; i < segments; i += 1) {
    const a = (Math.PI * 2 * i) / segments
    path.push(new Point64(
      Math.round((cx + radius * Math.cos(a)) * CLIPPER_SCALE),
      Math.round((cy + radius * Math.sin(a)) * CLIPPER_SCALE),
    ))
  }
  return path
}

function standeeTabPath64(cx: number, cy: number, half: number, shoulder: number, height: number, step: number): Path64 {
  const top = -height / 2
  const bottom = height / 2
  const ledge = bottom - step
  const r = Math.min(2, Math.max(0, half), step, Math.max(0, shoulder - half))
  const pts: [number, number][] = []
  const push = (lx: number, ly: number) => pts.push([cx + lx, cy + ly])
  const arc = (ox: number, oy: number, rad: number, a0: number, a1: number, steps = 6) => {
    if (rad <= 1e-4) {
      push(ox, oy)
      return
    }
    for (let s = 0; s <= steps; s += 1) {
      const a = a0 + ((a1 - a0) * s) / steps
      push(ox + rad * Math.cos(a), oy + rad * Math.sin(a))
    }
  }
  push(-shoulder, top)
  push(shoulder, top)
  arc(shoulder - r, ledge - r, r, 0, Math.PI / 2)
  push(half, ledge)
  arc(half - r, bottom - r, r, 0, Math.PI / 2)
  arc(-half + r, bottom - r, r, Math.PI / 2, Math.PI)
  push(-half, ledge)
  arc(-shoulder + r, ledge - r, r, Math.PI / 2, Math.PI)
  return toPath64(pts)
}

function paths64ToSvgPath(paths: Paths64): string {
  const parts: string[] = []
  for (const path of paths) {
    if (path.length < 3) continue
    parts.push(`M ${roundCoord(path[0].x / CLIPPER_SCALE)} ${roundCoord(path[0].y / CLIPPER_SCALE)}`)
    for (let i = 1; i < path.length; i += 1) {
      parts.push(`L ${roundCoord(path[i].x / CLIPPER_SCALE)} ${roundCoord(path[i].y / CLIPPER_SCALE)}`)
    }
    parts.push('Z')
  }
  return parts.join(' ')
}

/**
 * Fuse a live/pending contour with active round holes or standee tab in <0.5ms via Clipper2
 * so holes and standees NEVER vanish or flicker while sweeping the smooth brush or editing nodes.
 */
export function fuseContourWithAttachmentsSvgPath(
  contour: Contour,
  options: ImageEditOptions,
  roundHoles: RoundHoleItem[],
  standeePosition: Point,
): string {
  if (options.mode === 'outline') {
    return contourToSvgPath(contour)
  }

  const subjectOriginals = new Paths64()
  const interiorHoles = new Paths64()
  for (const poly of contour) {
    for (let ri = 0; ri < poly.length; ri += 1) {
      const pts = openRing(poly[ri])
      if (pts.length < 3) continue
      const spans = ringCubicSpans(pts)
      const sampled: [number, number][] = []
      for (const span of spans) {
        for (let s = 0; s < 10; s += 1) {
          sampled.push(s === 0 ? span.p1 : evalCubic(span, s / 10))
        }
      }
      let p64 = toPath64(sampled)
      if (!Clipper.isPositive(p64)) p64 = Clipper.reversePath(p64)
      if (ri === 0) subjectOriginals.push(p64)
      else interiorHoles.push(p64)
    }
  }
  if (subjectOriginals.length === 0) return contourToSvgPath(contour)

  let basePaths = Clipper.Union(subjectOriginals, undefined, FillRule.NonZero)
  if (interiorHoles.length > 0) {
    basePaths = Clipper.Difference(basePaths, interiorHoles, FillRule.NonZero)
  }

  const attach = attachmentGeometry(contour)

  if (options.mode === 'roundHole') {
    const activeHoles = roundHoles.filter(h => h.diameterMm > 0)
    if (activeHoles.length === 0) return paths64ToSvgPath(basePaths)
    const supports = new Paths64()
    const openings = new Paths64()
    for (const hole of activeHoles) {
      const snapped = attach.positionRoundHole(hole, { x: hole.x, y: hole.y })
      const inner = snapped.inner ?? hole.diameterMm / 2
      const outer = snapped.outer ?? (hole.outerDiameterMm === null ? inner + hole.edgeClearanceMm : hole.outerDiameterMm / 2)
      if (outer > 0) supports.push(circlePath64(snapped.x, snapped.y, Math.max(inner, outer)))
      if (inner > 0) openings.push(circlePath64(snapped.x, snapped.y, inner))
    }
    let fused = supports.length > 0 ? Clipper.Union(basePaths, supports, FillRule.NonZero) : basePaths
    if (openings.length > 0) {
      fused = Clipper.Difference(fused, openings, FillRule.NonZero)
    }
    return paths64ToSvgPath(fused)
  }

  // Standee mode
  const half = options.standeeWidthMm / 2
  const shoulder = half + options.holeEdgeClearanceMm
  const step = options.standeeStepHeightMm
  if (half <= 0 || step <= 0 || shoulder <= 0) return paths64ToSvgPath(basePaths)
  const snapped = attach.position(options, standeePosition)
  // Reconstruct snapped height from bottom contact relation: y = bottom + step - height / 2
  let maxBottom = -Infinity
  for (const poly of contour) {
    if (!poly[0]) continue
    for (const [, py] of poly[0]) {
      if (py > maxBottom) maxBottom = py
    }
  }
  const minHeight = Math.max(options.standeeHeightMm, step + 4)
  const height = Number.isFinite(maxBottom) ? Math.max(minHeight, (maxBottom + step - snapped.y) * 2) : minHeight
  const tabPaths = new Paths64()
  let tab64 = standeeTabPath64(snapped.x, snapped.y, half, shoulder, height, step)
  if (!Clipper.isPositive(tab64)) tab64 = Clipper.reversePath(tab64)
  tabPaths.push(tab64)
  const fused = Clipper.Union(basePaths, tabPaths, FillRule.NonZero)
  return paths64ToSvgPath(fused)
}

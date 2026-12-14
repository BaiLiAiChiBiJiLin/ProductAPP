import type { Contour, Point } from './types'

export type ContourEditTool = 'view' | 'vertex' | 'push' | 'smooth'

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

function laplacianPass(pts: [number, number][], factor: number): [number, number][] {
  const n = pts.length
  const out: [number, number][] = new Array(n)
  for (let i = 0; i < n; i += 1) {
    const prev = pts[(i - 1 + n) % n]
    const cur = pts[i]
    const next = pts[(i + 1) % n]
    const avgX = (prev[0] + next[0]) * 0.5
    const avgY = (prev[1] + next[1]) * 0.5
    out[i] = [cur[0] + (avgX - cur[0]) * factor, cur[1] + (avgY - cur[1]) * factor]
  }
  return out
}

/** One-click smooth: gently smooths sharp corners/jaggies via Taubin pass without deleting nodes or shrinking shape. */
export function smoothContour(contour: Contour, iterations = 2, strength = 0.35): Contour {
  const lambda = Math.min(0.5, Math.max(0.08, strength))
  const mu = -lambda * 0.96
  return contour.map(poly => poly.map(ring => {
    let pts = openRing(removeSmallSelfIntersections(ring))
    if (pts.length < 4) return closeRing(pts)
    for (let iter = 0; iter < iterations; iter += 1) {
      pts = laplacianPass(pts, lambda)
      pts = laplacianPass(pts, mu)
    }
    return removeSmallSelfIntersections(closeRing(pts))
  }))
}

/**
 * Smooth, anti-spike Push/Pull tool on sparse control nodes.
 * Uses sub-stepping, wide Gaussian falloff, and gentle neighbor relaxation so it never creates sharp needles.
 */
export function applyPushBrush(contour: Contour, from: Point, to: Point, radiusMm: number): Contour {
  const totalDx = to.x - from.x
  const totalDy = to.y - from.y
  const totalDist = Math.hypot(totalDx, totalDy)
  if (totalDist < 1e-4 || radiusMm <= 0) return contour

  const maxStep = Math.max(0.5, radiusMm * 0.22)
  const steps = Math.min(12, Math.max(1, Math.ceil(totalDist / maxStep)))
  const stepDx = totalDx / steps
  const stepDy = totalDy / steps
  const reach = radiusMm * 1.65

  return contour.map(poly => poly.map(ring => {
    let pts = openRing(ring)
    if (pts.length < 3) return ring
    let touched = false
    for (const p of pts) {
      if (Math.hypot(p[0] - from.x, p[1] - from.y) < reach + totalDist) {
        touched = true
        break
      }
    }
    if (!touched) return ring

    for (let s = 0; s < steps; s += 1) {
      const cx = from.x + stepDx * s
      const cy = from.y + stepDy * s
      const weights: number[] = new Array(pts.length)
      const moved: [number, number][] = pts.map(([x, y], idx) => {
        const d = Math.hypot(x - cx, y - cy)
        if (d >= reach) {
          weights[idx] = 0
          return [x, y]
        }
        const ratio = d / radiusMm
        const w = Math.exp(-1.8 * ratio * ratio)
        weights[idx] = w
        return [x + stepDx * w, y + stepDy * w]
      })
      // Light curvature relaxation on affected nodes so pushing stays silky round
      const n = moved.length
      pts = moved.map((cur, i) => {
        const w = weights[i]
        if (w < 0.05) return cur
        const prev = moved[(i - 1 + n) % n]
        const next = moved[(i + 1) % n]
        const relax = 0.14 * w
        return [
          cur[0] + ((prev[0] + next[0]) * 0.5 - cur[0]) * relax,
          cur[1] + ((prev[1] + next[1]) * 0.5 - cur[1]) * relax,
        ]
      })
    }
    return removeSmallSelfIntersections(closeRing(pts))
  }))
}

/** Local smooth brush: gently smooths vertices inside `radiusMm` as the mouse sweeps over the edge. */
export function applySmoothBrush(contour: Contour, center: Point, radiusMm: number, strength = 0.55): Contour {
  if (radiusMm <= 0 || strength <= 0) return contour
  const clamped = Math.min(0.85, Math.max(0.1, strength))
  return contour.map(poly => poly.map(ring => {
    let pts = openRing(ring)
    if (pts.length < 4) return ring
    let touched = false
    for (const p of pts) {
      if (Math.hypot(p[0] - center.x, p[1] - center.y) < radiusMm) {
        touched = true
        break
      }
    }
    if (!touched) return ring
    for (let pass = 0; pass < 2; pass += 1) {
      const n = pts.length
      const next: [number, number][] = new Array(n)
      for (let i = 0; i < n; i += 1) {
        const cur = pts[i]
        const dist = Math.hypot(cur[0] - center.x, cur[1] - center.y)
        if (dist >= radiusMm) {
          next[i] = cur
          continue
        }
        const t = dist / radiusMm
        const w = 0.5 * (1 + Math.cos(Math.PI * t)) * clamped
        const prev = pts[(i - 1 + n) % n]
        const after = pts[(i + 1) % n]
        const avgX = (prev[0] + after[0]) * 0.5
        const avgY = (prev[1] + after[1]) * 0.5
        next[i] = [cur[0] + (avgX - cur[0]) * w, cur[1] + (avgY - cur[1]) * w]
      }
      pts = next
    }
    return removeSmallSelfIntersections(closeRing(pts))
  }))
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

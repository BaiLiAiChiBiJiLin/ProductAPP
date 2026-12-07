import type { BoundingBox, ContourShape, Point2D } from './types'

export const EPSILON = 1e-6
export const DEFAULT_CHORD_TOLERANCE = 0.05 // mm

export function dist2D(a: Point2D, b: Point2D): number {
  return Math.hypot(b.x - a.x, b.y - a.y)
}

export function distSq2D(a: Point2D, b: Point2D): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  return dx * dx + dy * dy
}

export function pointsEqual(a: Point2D, b: Point2D, tol = 1e-4): boolean {
  return distSq2D(a, b) <= tol * tol
}

/**
 * Signed area of a simple polygon using the Shoelace formula.
 * Positive => CCW in standard Cartesian (+Y up), Negative => CW.
 */
export function computeSignedArea(points: Point2D[]): number {
  const n = points.length
  if (n < 3) return 0
  let sum = 0
  for (let i = 0; i < n; i++) {
    const p1 = points[i]
    const p2 = points[(i + 1) % n]
    sum += p1.x * p2.y - p2.x * p1.y
  }
  return sum * 0.5
}

export function computeBoundingBox(points: Point2D[]): BoundingBox {
  if (points.length === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 }
  }
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const p of points) {
    if (p.x < minX) minX = p.x
    if (p.y < minY) minY = p.y
    if (p.x > maxX) maxX = p.x
    if (p.y > maxY) maxY = p.y
  }
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: maxX - minX,
    height: maxY - minY,
  }
}

export function mergeBoundingBoxes(boxes: BoundingBox[]): BoundingBox {
  if (boxes.length === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 }
  }
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const b of boxes) {
    if (b.minX < minX) minX = b.minX
    if (b.minY < minY) minY = b.minY
    if (b.maxX > maxX) maxX = b.maxX
    if (b.maxY > maxY) maxY = b.maxY
  }
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: maxX - minX,
    height: maxY - minY,
  }
}

/**
 * Ensure polygon has desired winding order (true = CCW, false = CW).
 */
export function ensureWinding(points: Point2D[], ccw: boolean): Point2D[] {
  const area = computeSignedArea(points)
  if ((ccw && area < 0) || (!ccw && area > 0)) {
    return [...points].reverse()
  }
  return [...points]
}

/**
 * Remove consecutive duplicate points (and closing duplicate if closed).
 */
export function cleanPolygonPoints(points: Point2D[], closed = true, tol = 1e-4): Point2D[] {
  if (points.length === 0) return []
  const cleaned: Point2D[] = [points[0]]
  for (let i = 1; i < points.length; i++) {
    if (!pointsEqual(points[i], cleaned[cleaned.length - 1], tol)) {
      cleaned.push(points[i])
    }
  }
  if (closed && cleaned.length > 1 && pointsEqual(cleaned[0], cleaned[cleaned.length - 1], tol)) {
    cleaned.pop()
  }
  return cleaned
}

/**
 * Ray-casting point-in-polygon test.
 */
export function isPointInPolygon(pt: Point2D, polygon: Point2D[]): boolean {
  let inside = false
  const n = polygon.length
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = polygon[i].x
    const yi = polygon[i].y
    const xj = polygon[j].x
    const yj = polygon[j].y

    const intersect =
      yi > pt.y !== yj > pt.y &&
      pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi + 1e-15) + xi
    if (intersect) inside = !inside
  }
  return inside
}

/**
 * Test if inner loop is strictly contained inside outer loop.
 */
export function isLoopInsideLoop(inner: Point2D[], innerBox: BoundingBox, outer: Point2D[], outerBox: BoundingBox): boolean {
  if (
    innerBox.minX < outerBox.minX - 1e-3 ||
    innerBox.maxX > outerBox.maxX + 1e-3 ||
    innerBox.minY < outerBox.minY - 1e-3 ||
    innerBox.maxY > outerBox.maxY + 1e-3
  ) {
    return false
  }
  // Test several vertices of inner to avoid edge-coincidence artifacts
  const step = Math.max(1, Math.floor(inner.length / 8))
  let insideCount = 0
  let tested = 0
  for (let i = 0; i < inner.length; i += step) {
    tested++
    if (isPointInPolygon(inner[i], outer)) {
      insideCount++
    }
  }
  return tested > 0 && insideCount >= Math.ceil(tested * 0.6)
}

/**
 * Discretize a circular arc into polyline points with chord height (sagitta) error <= chordTolerance (default 0.05 mm).
 * Angles in radians. Sweep is CCW when ccw=true, CW when ccw=false.
 */
export function discretizeArc(
  cx: number,
  cy: number,
  radius: number,
  startAngle: number,
  endAngle: number,
  ccw = true,
  chordTolerance = DEFAULT_CHORD_TOLERANCE,
  includeEnd = true
): Point2D[] {
  if (radius <= EPSILON) {
    return [{ x: cx, y: cy }]
  }

  let sweep = endAngle - startAngle
  if (ccw) {
    while (sweep <= 0) sweep += Math.PI * 2
    while (sweep > Math.PI * 2 + EPSILON) sweep -= Math.PI * 2
  } else {
    while (sweep >= 0) sweep -= Math.PI * 2
    while (sweep < -Math.PI * 2 - EPSILON) sweep += Math.PI * 2
  }

  const absSweep = Math.abs(sweep)
  const effectiveTol = Math.min(chordTolerance, radius * 0.5)
  const maxStepAngle =
    effectiveTol >= radius ? Math.PI / 4 : 2 * Math.acos(Math.max(-1, 1 - effectiveTol / radius))
  const minSegments = absSweep > Math.PI * 1.99 ? 16 : 2
  const segments = Math.max(minSegments, Math.ceil(absSweep / Math.max(maxStepAngle, 1e-4)))

  const pts: Point2D[] = []
  const count = includeEnd ? segments : segments - 1
  for (let i = 0; i <= count; i++) {
    const angle = startAngle + (sweep * i) / segments
    pts.push({
      x: cx + radius * Math.cos(angle),
      y: cy + radius * Math.sin(angle),
    })
  }
  return pts
}

/**
 * Discretize a full circle with chord height error <= chordTolerance.
 * Returns closed polygon points (without repeating start point).
 */
export function discretizeCircle(
  cx: number,
  cy: number,
  radius: number,
  chordTolerance = DEFAULT_CHORD_TOLERANCE
): Point2D[] {
  if (radius <= EPSILON) {
    return [{ x: cx, y: cy }]
  }
  const effectiveTol = Math.min(chordTolerance, radius * 0.5)
  const maxStepAngle =
    effectiveTol >= radius ? Math.PI / 4 : 2 * Math.acos(Math.max(-1, 1 - effectiveTol / radius))
  const rawSegments = Math.ceil((Math.PI * 2) / Math.max(maxStepAngle, 1e-4))
  // Always a multiple of 4 so circle bbox & centroid match exact (cx, cy, radius) to 0.0000mm
  const segments = Math.max(32, Math.ceil(rawSegments / 4) * 4)
  const pts: Point2D[] = []
  for (let i = 0; i < segments; i++) {
    const angle = (Math.PI * 2 * i) / segments
    pts.push({
      x: cx + radius * Math.cos(angle),
      y: cy + radius * Math.sin(angle),
    })
  }
  return pts
}

/**
 * Discretize a DXF LWPOLYLINE bulge segment between p1 and p2.
 * bulge = tan(sweepAngle / 4), positive = CCW arc, negative = CW arc.
 * Returns intermediate points + p2 (excluding p1).
 */
export function discretizeBulgeSegment(
  p1: Point2D,
  p2: Point2D,
  bulge: number,
  chordTolerance = DEFAULT_CHORD_TOLERANCE
): Point2D[] {
  if (Math.abs(bulge) < 1e-6) {
    return [p2]
  }

  const dx = p2.x - p1.x
  const dy = p2.y - p1.y
  const chord = Math.hypot(dx, dy)
  if (chord < EPSILON) {
    return []
  }

  const theta = 4 * Math.atan(bulge) // signed sweep angle in radians
  const halfTheta = theta / 2
  const sinHalf = Math.sin(halfTheta)
  if (Math.abs(sinHalf) < 1e-7) {
    return [p2]
  }

  const radius = Math.abs(chord / (2 * sinHalf))
  // Signed distance from chord midpoint to arc center along left normal
  const midX = (p1.x + p2.x) / 2
  const midY = (p1.y + p2.y) / 2
  const sagittaToCenter = (chord / 2) * ((1 - bulge * bulge) / (2 * bulge))

  // Unit left normal of p1->p2 is (-dy/chord, dx/chord)
  const nx = -dy / chord
  const ny = dx / chord
  const cx = midX + nx * sagittaToCenter
  const cy = midY + ny * sagittaToCenter

  const startAngle = Math.atan2(p1.y - cy, p1.x - cx)
  const endAngle = Math.atan2(p2.y - cy, p2.x - cx)
  const pts = discretizeArc(cx, cy, radius, startAngle, endAngle, bulge > 0, chordTolerance, true)
  // Exclude first point (p1) and ensure exact p2 at end
  if (pts.length > 0) {
    pts.shift()
    if (pts.length > 0) {
      pts[pts.length - 1] = { x: p2.x, y: p2.y }
    } else {
      pts.push({ x: p2.x, y: p2.y })
    }
  }
  return pts
}

/**
 * Compute perimeter length of a closed polygon.
 */
export function computePerimeter(points: Point2D[]): number {
  const n = points.length
  if (n < 2) return 0
  let total = 0
  for (let i = 0; i < n; i++) {
    total += dist2D(points[i], points[(i + 1) % n])
  }
  return total
}

/**
 * Sample a point and unit tangent at arc-length distance `s` along a closed polygon.
 */
export function sampleClosedPolygonAtDistance(
  points: Point2D[],
  distance: number
): { point: Point2D; tangent: Point2D; edgeIndex: number } {
  const n = points.length
  const perimeter = computePerimeter(points)
  if (n < 2 || perimeter <= EPSILON) {
    return { point: points[0] ?? { x: 0, y: 0 }, tangent: { x: 1, y: 0 }, edgeIndex: 0 }
  }

  let s = ((distance % perimeter) + perimeter) % perimeter
  for (let i = 0; i < n; i++) {
    const a = points[i]
    const b = points[(i + 1) % n]
    const segLen = dist2D(a, b)
    if (segLen <= EPSILON) continue
    if (s <= segLen + 1e-7 || i === n - 1) {
      const t = Math.min(1, Math.max(0, s / segLen))
      return {
        point: { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t },
        tangent: { x: (b.x - a.x) / segLen, y: (b.y - a.y) / segLen },
        edgeIndex: i,
      }
    }
    s -= segLen
  }
  const a = points[0]
  const b = points[1]
  const len = Math.max(dist2D(a, b), EPSILON)
  return { point: a, tangent: { x: (b.x - a.x) / len, y: (b.y - a.y) / len }, edgeIndex: 0 }
}

/**
 * Find the closest point on a closed polygon to a query point.
 */
export function closestPointOnClosedPolygon(pt: Point2D, polygon: Point2D[]): Point2D {
  const n = polygon.length
  if (n === 0) return pt
  if (n === 1) return polygon[0]

  let bestDistSq = Infinity
  let bestPt = polygon[0]

  for (let i = 0; i < n; i++) {
    const a = polygon[i]
    const b = polygon[(i + 1) % n]
    const abx = b.x - a.x
    const aby = b.y - a.y
    const lenSq = abx * abx + aby * aby
    let t = 0
    if (lenSq > EPSILON * EPSILON) {
      t = Math.max(0, Math.min(1, ((pt.x - a.x) * abx + (pt.y - a.y) * aby) / lenSq))
    }
    const proj = { x: a.x + abx * t, y: a.y + aby * t }
    const dSq = distSq2D(pt, proj)
    if (dSq < bestDistSq) {
      bestDistSq = dSq
      bestPt = proj
    }
  }
  return bestPt
}

/**
 * Rotate a closed polygon so it starts at the midpoint of its longest edge.
 * This provides a clean, straight-edge entry/exit point for arc lead-in/lead-out and tab spacing.
 */
export function rotateClosedPolygonToLongestEdgeMidpoint(points: Point2D[]): Point2D[] {
  const n = points.length
  if (n < 3) return [...points]

  let longestIdx = 0
  let maxLen = -1
  for (let i = 0; i < n; i++) {
    const len = dist2D(points[i], points[(i + 1) % n])
    if (len > maxLen) {
      maxLen = len
      longestIdx = i
    }
  }

  const a = points[longestIdx]
  const b = points[(longestIdx + 1) % n]
  const mid: Point2D = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }

  const result: Point2D[] = [mid]
  for (let offset = 1; offset <= n; offset++) {
    result.push(points[(longestIdx + offset) % n])
  }
  return cleanPolygonPoints(result, true, 1e-5)
}

/**
 * Rotate a closed polygon so it starts at the exact point on its boundary closest to `target`.
 * Guarantees concentric radial multi-passes share aligned lead-in/lead-out locations.
 */
export function rotateClosedPolygonToClosestPoint(points: Point2D[], target: Point2D): Point2D[] {
  const n = points.length
  if (n < 3) return [...points]

  let bestEdge = 0
  let bestDistSq = Infinity
  let bestPt = points[0]

  for (let i = 0; i < n; i++) {
    const a = points[i]
    const b = points[(i + 1) % n]
    const abx = b.x - a.x
    const aby = b.y - a.y
    const lenSq = abx * abx + aby * aby
    let t = 0
    if (lenSq > EPSILON * EPSILON) {
      t = Math.max(0, Math.min(1, ((target.x - a.x) * abx + (target.y - a.y) * aby) / lenSq))
    }
    const proj = { x: a.x + abx * t, y: a.y + aby * t }
    const dSq = distSq2D(target, proj)
    if (dSq < bestDistSq) {
      bestDistSq = dSq
      bestEdge = i
      bestPt = proj
    }
  }

  const result: Point2D[] = [bestPt]
  for (let offset = 1; offset <= n; offset++) {
    result.push(points[(bestEdge + offset) % n])
  }
  return cleanPolygonPoints(result, true, 1e-5)
}

/**
 * Perpendicular distance from point p to segment a-b.
 */
export function pointToSegmentDistance(p: Point2D, a: Point2D, b: Point2D): number {
  const abx = b.x - a.x
  const aby = b.y - a.y
  const lenSq = abx * abx + aby * aby
  if (lenSq <= EPSILON * EPSILON) {
    return dist2D(p, a)
  }
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * abx + (p.y - a.y) * aby) / lenSq))
  return Math.hypot(p.x - (a.x + abx * t), p.y - (a.y + aby * t))
}

/**
 * Adaptively discretize a parametric 2D curve C(t) over [tStart, tEnd]
 * ensuring chord deviation <= chordTolerance (default 0.05 mm).
 */
export function adaptivelyDiscretizeCurve(
  evaluate: (t: number) => Point2D,
  tStart: number,
  tEnd: number,
  chordTolerance = DEFAULT_CHORD_TOLERANCE,
  initialSubdivisions = 4,
  maxDepth = 10
): Point2D[] {
  const span = tEnd - tStart
  if (Math.abs(span) <= EPSILON) {
    return [evaluate(tStart)]
  }

  const result: Point2D[] = [evaluate(tStart)]

  function subdivide(t0: number, p0: Point2D, t1: number, p1: Point2D, depth: number) {
    const tm = (t0 + t1) * 0.5
    const pm = evaluate(tm)
    const pq1 = evaluate(t0 + (t1 - t0) * 0.25)
    const pq3 = evaluate(t0 + (t1 - t0) * 0.75)

    const maxErr = Math.max(
      pointToSegmentDistance(pm, p0, p1),
      pointToSegmentDistance(pq1, p0, p1),
      pointToSegmentDistance(pq3, p0, p1)
    )

    if ((maxErr <= chordTolerance && depth >= 1) || depth >= maxDepth || dist2D(p0, p1) <= chordTolerance * 0.5) {
      result.push(p1)
      return
    }

    subdivide(t0, p0, tm, pm, depth + 1)
    subdivide(tm, pm, t1, p1, depth + 1)
  }

  const steps = Math.max(1, initialSubdivisions)
  for (let i = 0; i < steps; i++) {
    const a = tStart + (span * i) / steps
    const b = tStart + (span * (i + 1)) / steps
    subdivide(a, evaluate(a), b, evaluate(b), 0)
  }

  return result
}

/**
 * Evaluate a B-Spline (DXF SPLINE entity) via De Boor's algorithm and adaptively discretize
 * into polyline points with chord height error <= chordTolerance (default 0.05 mm).
 */
export function discretizeBSpline(
  controlPoints: Point2D[],
  degreeInput: number,
  knotsInput?: number[],
  chordTolerance = DEFAULT_CHORD_TOLERANCE
): Point2D[] {
  const nPts = controlPoints.length
  if (nPts < 2) return [...controlPoints]

  const degree = Math.max(1, Math.min(degreeInput || 3, nPts - 1))
  if (degree === 1) {
    return [...controlPoints]
  }

  const expectedKnotCount = nPts + degree + 1
  let knots: number[]

  if (knotsInput && knotsInput.length === expectedKnotCount) {
    knots = knotsInput
  } else {
    // Construct standard clamped uniform knot vector
    knots = new Array<number>(expectedKnotCount)
    const interiorCount = nPts - degree - 1
    for (let i = 0; i <= degree; i++) knots[i] = 0
    for (let i = 1; i <= interiorCount; i++) {
      knots[degree + i] = i / (interiorCount + 1)
    }
    for (let i = nPts; i < expectedKnotCount; i++) knots[i] = 1
  }

  const tMin = knots[degree]
  const tMax = knots[nPts]
  if (tMax <= tMin + EPSILON) {
    return [...controlPoints]
  }

  const evaluateDeBoor = (tRaw: number): Point2D => {
    const t = Math.max(tMin, Math.min(tMax, tRaw))

    // Find knot span index k such that knots[k] <= t < knots[k + 1]
    let k = degree
    if (t >= tMax - 1e-12) {
      k = nPts - 1
      while (k > degree && knots[k] >= tMax - 1e-12) {
        k--
      }
    } else {
      for (let i = degree; i < nPts; i++) {
        if (t >= knots[i] && t < knots[i + 1]) {
          k = i
          break
        }
      }
    }

    // Copy local control points for De Boor recursion
    const d: Point2D[] = new Array(degree + 1)
    for (let j = 0; j <= degree; j++) {
      const idx = Math.max(0, Math.min(nPts - 1, j + k - degree))
      d[j] = { x: controlPoints[idx].x, y: controlPoints[idx].y }
    }

    for (let r = 1; r <= degree; r++) {
      for (let j = degree; j >= r; j--) {
        const idx = j + k - degree
        const denom = knots[idx + degree + 1 - r] - knots[idx]
        const alpha = Math.abs(denom) < 1e-12 ? 0 : (t - knots[idx]) / denom
        d[j] = {
          x: (1 - alpha) * d[j - 1].x + alpha * d[j].x,
          y: (1 - alpha) * d[j - 1].y + alpha * d[j].y,
        }
      }
    }
    return d[degree]
  }

  // Extract unique non-zero knot spans within [tMin, tMax]
  const uniqueKnots: number[] = [tMin]
  for (let i = degree + 1; i <= nPts; i++) {
    if (knots[i] > uniqueKnots[uniqueKnots.length - 1] + 1e-9) {
      uniqueKnots.push(knots[i])
    }
  }

  const allPts: Point2D[] = []
  for (let s = 0; s < uniqueKnots.length - 1; s++) {
    const spanPts = adaptivelyDiscretizeCurve(
      evaluateDeBoor,
      uniqueKnots[s],
      uniqueKnots[s + 1],
      chordTolerance,
      2,
      9
    )
    if (allPts.length === 0) {
      allPts.push(...spanPts)
    } else {
      allPts.push(...spanPts.slice(1))
    }
  }

  return allPts
}

/**
 * Discretize a DXF ELLIPSE (full or partial arc) with chord height error <= chordTolerance.
 * majorAxis is the relative vector from center to major axis endpoint.
 * startAngle & endAngle are parametric angles in radians (0 .. 2*PI).
 */
export function discretizeEllipse(
  cx: number,
  cy: number,
  majorAxisX: number,
  majorAxisY: number,
  axisRatio: number,
  startAngle = 0,
  endAngle = Math.PI * 2,
  chordTolerance = DEFAULT_CHORD_TOLERANCE
): { points: Point2D[]; isFullClosed: boolean } {
  const majorLen = Math.hypot(majorAxisX, majorAxisY)
  if (majorLen <= EPSILON) {
    return { points: [], isFullClosed: false }
  }

  const ratio = Math.max(1e-4, Math.abs(axisRatio || 1))
  // Minor axis is 90 deg CCW from major axis, scaled by axisRatio
  const minorAxisX = -majorAxisY * ratio
  const minorAxisY = majorAxisX * ratio

  let sweep = endAngle - startAngle
  while (sweep <= 1e-6) sweep += Math.PI * 2
  const isFullClosed = sweep >= Math.PI * 2 - 1e-4
  const tEnd = isFullClosed ? startAngle + Math.PI * 2 : startAngle + sweep

  const evaluate = (t: number): Point2D => {
    const c = Math.cos(t)
    const s = Math.sin(t)
    return {
      x: cx + majorAxisX * c + minorAxisX * s,
      y: cy + majorAxisY * c + minorAxisY * s,
    }
  }

  const initSteps = Math.max(4, Math.ceil((sweep / (Math.PI * 2)) * 12))
  const pts = adaptivelyDiscretizeCurve(evaluate, startAngle, tEnd, chordTolerance, initSteps, 9)
  return { points: pts, isFullClosed }
}

/**
 * Compute 2D convex hull using Andrew's monotone chain algorithm (CCW order, no duplicate end).
 */
function computeConvexHull(points: Point2D[]): Point2D[] {
  if (points.length <= 3) return [...points]
  const sorted = [...points].sort((a, b) => (a.x !== b.x ? a.x - b.x : a.y - b.y))
  const cross = (o: Point2D, a: Point2D, b: Point2D) =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x)

  const lower: Point2D[] = []
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop()
    }
    lower.push(p)
  }

  const upper: Point2D[] = []
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i]
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop()
    }
    upper.push(p)
  }

  lower.pop()
  upper.pop()
  return lower.concat(upper)
}

/**
 * Compute minimum-area oriented bounding box (rotation-invariant true width & length).
 */
export function computeOrientedBBox(points: Point2D[]): {
  shortSide: number
  longSide: number
  boxArea: number
} {
  if (points.length < 3) {
    const box = computeBoundingBox(points)
    const shortSide = Math.min(box.width, box.height)
    const longSide = Math.max(box.width, box.height)
    return { shortSide, longSide, boxArea: shortSide * longSide }
  }

  const hull = computeConvexHull(points)
  const m = hull.length
  if (m < 3) {
    const box = computeBoundingBox(points)
    const shortSide = Math.min(box.width, box.height)
    const longSide = Math.max(box.width, box.height)
    return { shortSide, longSide, boxArea: shortSide * longSide }
  }

  let bestArea = Infinity
  let bestShort = 0
  let bestLong = 0

  for (let i = 0; i < m; i++) {
    const a = hull[i]
    const b = hull[(i + 1) % m]
    const dx = b.x - a.x
    const dy = b.y - a.y
    const len = Math.hypot(dx, dy)
    if (len <= EPSILON) continue

    const ux = dx / len
    const uy = dy / len
    const vx = -uy
    const vy = ux

    let minU = Infinity
    let maxU = -Infinity
    let minV = Infinity
    let maxV = -Infinity

    for (let j = 0; j < m; j++) {
      const p = hull[j]
      const projU = p.x * ux + p.y * uy
      const projV = p.x * vx + p.y * vy
      if (projU < minU) minU = projU
      if (projU > maxU) maxU = projU
      if (projV < minV) minV = projV
      if (projV > maxV) maxV = projV
    }

    const spanU = maxU - minU
    const spanV = maxV - minV
    const area = spanU * spanV
    if (area < bestArea) {
      bestArea = area
      bestShort = Math.min(spanU, spanV)
      bestLong = Math.max(spanU, spanV)
    }
  }

  if (!Number.isFinite(bestArea)) {
    const box = computeBoundingBox(points)
    const shortSide = Math.min(box.width, box.height)
    const longSide = Math.max(box.width, box.height)
    return { shortSide, longSide, boxArea: shortSide * longSide }
  }

  return { shortSide: bestShort, longSide: bestLong, boxArea: bestArea }
}

/**
 * Classify a closed contour into rotation-invariant geometric shape:
 * - 'circle': circular holes (keychain hanging holes, round cutouts)
 * - 'slot': rectangular / obround slots (standee base insertion slots at any angle)
 * - 'other': irregular inner cutouts / polygons / squares
 */
export function classifyContourShape(
  points: Point2D[],
  area: number
): {
  shape: ContourShape
  obbShort: number
  obbLong: number
  circularity: number
} {
  const perimeter = computePerimeter(points)
  const obb = computeOrientedBBox(points)
  const circularity = perimeter > EPSILON ? (4 * Math.PI * area) / (perimeter * perimeter) : 0
  const aspectRatio = obb.shortSide > EPSILON ? obb.longSide / obb.shortSide : 999
  const rectangularity = obb.boxArea > EPSILON ? area / obb.boxArea : 0

  let shape: ContourShape = 'other'
  if (circularity >= 0.89 && aspectRatio <= 1.15) {
    shape = 'circle'
  } else if (aspectRatio >= 1.5 && rectangularity >= 0.72) {
    shape = 'slot'
  }

  return {
    shape,
    obbShort: Math.round(obb.shortSide * 1000) / 1000,
    obbLong: Math.round(obb.longSide * 1000) / 1000,
    circularity: Math.round(circularity * 10000) / 10000,
  }
}

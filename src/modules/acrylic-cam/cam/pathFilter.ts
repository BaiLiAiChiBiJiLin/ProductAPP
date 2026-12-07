import type { ArcMoveMeta, Point2D, ToolMove } from './types'
import { dist2D, EPSILON } from './geometry'

export interface ArcFitResult {
  moves: ToolMove[]
  arcsFitted: number
  segmentsSaved: number
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000
}

function pointToSegmentDist(p: Point2D, a: Point2D, b: Point2D): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const lenSq = dx * dx + dy * dy
  if (lenSq < 1e-12) return dist2D(p, a)
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq))
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy))
}

/**
 * Ramer-Douglas-Peucker simplification for an open polyline.
 * Always preserves first and last points exactly.
 */
export function simplifyOpenPolylineDP(points: Point2D[], toleranceMm: number): Point2D[] {
  if (points.length <= 2 || toleranceMm <= 1e-6) return points

  const keep = new Uint8Array(points.length)
  keep[0] = 1
  keep[points.length - 1] = 1

  const stack: [number, number][] = [[0, points.length - 1]]
  while (stack.length > 0) {
    const [start, end] = stack.pop()!
    if (end <= start + 1) continue

    let maxDist = -1
    let maxIdx = -1
    const a = points[start]
    const b = points[end]

    for (let i = start + 1; i < end; i++) {
      const d = pointToSegmentDist(points[i], a, b)
      if (d > maxDist) {
        maxDist = d
        maxIdx = i
      }
    }

    if (maxDist > toleranceMm && maxIdx >= 0) {
      keep[maxIdx] = 1
      stack.push([start, maxIdx], [maxIdx, end])
    }
  }

  const result: Point2D[] = []
  for (let i = 0; i < points.length; i++) {
    if (keep[i]) result.push(points[i])
  }
  return result
}

/**
 * Ramer-Douglas-Peucker simplification for a closed polygon.
 * Preserves polygon[0] (entry seam) and polygon[1] (initial lead-in tangent edge)
 * so tangent arc lead-in/out alignment remains exact.
 */
export function simplifyClosedPolylineDP(points: Point2D[], toleranceMm: number): Point2D[] {
  if (points.length <= 4 || toleranceMm <= 1e-6) return points

  // Treat as open chain starting at points[0] and closing back to points[0],
  // keeping points[1] pinned so the entry edge tangent doesn't rotate.
  const closedSeq = [...points, points[0]]
  const tailSimplified = simplifyOpenPolylineDP(closedSeq.slice(1), toleranceMm)
  // tailSimplified starts with points[1] and ends with points[0]
  const out = [points[0], ...tailSimplified.slice(0, -1)]
  return out.length >= 3 ? out : points
}

/**
 * Exact circumcircle through 3 points (returns null if collinear or out of safe CNC radius bounds).
 */
function fitCircle3Points(
  p1: Point2D,
  p2: Point2D,
  p3: Point2D,
  minR = 0.25,
  maxR = 500
): { cx: number; cy: number; r: number; cw: boolean } | null {
  const ax = p1.x
  const ay = p1.y
  const bx = p2.x
  const by = p2.y
  const cx = p3.x
  const cy = p3.y

  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by))
  if (Math.abs(d) < 1e-7) return null

  const a2 = ax * ax + ay * ay
  const b2 = bx * bx + by * by
  const c2 = cx * cx + cy * cy

  const ux = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d
  const uy = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d
  const r = Math.hypot(ax - ux, ay - uy)

  if (!Number.isFinite(r) || r < minR || r > maxR) return null

  // Cross product (p2 - p1) x (p3 - p2): < 0 means CW, > 0 means CCW
  const cross = (bx - ax) * (cy - by) - (by - ay) * (cx - bx)
  if (Math.abs(cross) < 1e-8) return null

  return { cx: ux, cy: uy, r, cw: cross < 0 }
}

/**
 * Project circle center onto the perpendicular bisector of rounded 3-decimal endpoints
 * so that start-radius and end-radius match within <= 0.001 mm on Fanuc/NcStudio controllers.
 */
function snapCenterToBisector(
  pStart: Point2D,
  pEnd: Point2D,
  rawCx: number,
  rawCy: number
): { cx: number; cy: number; i: number; j: number; r: number } | null {
  const x0 = round3(pStart.x)
  const y0 = round3(pStart.y)
  const x1 = round3(pEnd.x)
  const y1 = round3(pEnd.y)
  const dx = x1 - x0
  const dy = y1 - y0
  const chordSq = dx * dx + dy * dy
  if (chordSq < 1e-6) return null

  const mx = (x0 + x1) * 0.5
  const my = (y0 + y1) * 0.5
  // Perpendicular vector (-dy, dx)
  const proj = ((rawCx - mx) * -dy + (rawCy - my) * dx) / chordSq
  const bisCx = mx - dy * proj
  const bisCy = my + dx * proj

  const i = round3(bisCx - x0)
  const j = round3(bisCy - y0)
  const effCx = x0 + i
  const effCy = y0 + j

  const r0 = Math.hypot(x0 - effCx, y0 - effCy)
  const r1 = Math.hypot(x1 - effCx, y1 - effCy)
  if (Math.abs(r0 - r1) > 0.0015 || r0 < 0.25 || r0 > 500) {
    return null
  }
  return { cx: round4(effCx), cy: round4(effCy), i, j, r: round4((r0 + r1) * 0.5) }
}

/**
 * Validate whether polyline slice pts[start..end] fits a single CNC-safe circular arc
 * within `tol` mm (checking every vertex, every segment midpoint, monotonic winding, and sweep <= 175 deg).
 */
function tryFitArcSpan(
  pts: Point2D[],
  start: number,
  end: number,
  tol: number
): ArcMoveMeta | null {
  const count = end - start
  if (count < 3) return null // Need at least 3 G1 segments to justify replacing with 1 G2/G3

  const pStart = pts[start]
  const pEnd = pts[end]
  const pMid = pts[start + Math.floor(count / 2)]

  // Cap max radius at 120mm so long straight edges can never be falsely bowed into huge flat arcs
  const rawCircle = fitCircle3Points(pStart, pMid, pEnd, 0.25, 120)
  if (!rawCircle) return null

  const snapped = snapCenterToBisector(pStart, pEnd, rawCircle.cx, rawCircle.cy)
  if (!snapped) return null

  const { cx, cy, i, j, r } = snapped
  const cw = rawCircle.cw

  // Strict max chord-to-arc deviation (sagitta) allowed when replacing any G1 segment with an arc.
  // Prevents a long straight edge from bowing away from its true linear path!
  const maxMidSagitta = Math.min(0.055, Math.max(tol * 3, 0.05))
  const maxSegLenAllowed = Math.min(6.0, r * 0.55)

  let totalSweep = 0
  let prevAng = Math.atan2(pts[start].y - cy, pts[start].x - cx)
  let minSegLen = Infinity
  let maxSegLen = 0
  let prevDx = 0
  let prevDy = 0
  let prevLen = 0

  for (let k = start + 1; k <= end; k++) {
    const pk = pts[k]
    const pPrev = pts[k - 1]

    // 1. Vertex radial deviation check
    const distV = Math.hypot(pk.x - cx, pk.y - cy)
    if (Math.abs(distV - r) > tol) return null

    // 2. Segment chord length guard (straight edges > 6mm must NEVER be absorbed into an arc)
    const dx = pk.x - pPrev.x
    const dy = pk.y - pPrev.y
    const segLen = Math.hypot(dx, dy)
    if (segLen < 1e-4 || segLen > maxSegLenAllowed) return null
    if (segLen < minSegLen) minSegLen = segLen
    if (segLen > maxSegLen) maxSegLen = segLen

    // 3. True midpoint-to-arc sagitta check: actual radial distance from fitted arc at chord midpoint
    const midX = (pPrev.x + pk.x) * 0.5
    const midY = (pPrev.y + pk.y) * 0.5
    const distMid = Math.hypot(midX - cx, midY - cy)
    if (Math.abs(r - distMid) > maxMidSagitta) return null

    // 4. Interior vertex turning-angle consistency (rejects collinear straight segments & sharp corners)
    if (k > start + 1) {
      const cross = (prevDx * dy - prevDy * dx) / (prevLen * segLen)
      const dot = (prevDx * dx + prevDy * dy) / (prevLen * segLen)
      const turnAng = Math.atan2(cross, dot)
      const absTurn = Math.abs(turnAng)
      // Must genuinely bend in the arc's CW/CCW direction (between 0.3 deg and 45 deg per vertex)
      if (absTurn < (0.3 * Math.PI) / 180 || absTurn > (45 * Math.PI) / 180) return null
      if (cw && turnAng >= 0) return null
      if (!cw && turnAng <= 0) return null
    }
    prevDx = dx
    prevDy = dy
    prevLen = segLen

    // 5. Monotonic angular sweep in the fitted CW/CCW direction
    const ang = Math.atan2(pk.y - cy, pk.x - cx)
    let dAng = ang - prevAng
    while (dAng <= -Math.PI) dAng += Math.PI * 2
    while (dAng > Math.PI) dAng -= Math.PI * 2

    if (cw) {
      if (dAng >= 1e-4) return null
      totalSweep += -dAng
    } else {
      if (dAng <= -1e-4) return null
      totalSweep += dAng
    }

    if (totalSweep > (175 * Math.PI) / 180) return null
    prevAng = ang
  }

  // Reject mixed fillet + straight-edge spans where segment lengths jump abruptly
  if (minSegLen > 0 && maxSegLen / minSegLen > 4.0) return null

  // Must turn at least 4 degrees so nearly-straight lines remain crisp G1 lines
  if (totalSweep < (4 * Math.PI) / 180) return null

  return {
    cw,
    cx,
    cy,
    i,
    j,
    radius: r,
  }
}

/**
 * Mastercam-style XY Arc Filter: compresses runs of consecutive planar G1 `cut` moves
 * into exact G2/G3 circular arc blocks wherever curvature matches within `toleranceMm`.
 * Preserves rapids, plunges, leads, tabs, and Z-changes untouched.
 */
export function fitArcsToToolMoves(moves: ToolMove[], toleranceMm = 0.015): ArcFitResult {
  if (moves.length < 4 || toleranceMm <= 1e-6) {
    return { moves, arcsFitted: 0, segmentsSaved: 0 }
  }

  const out: ToolMove[] = []
  let arcsFitted = 0
  let segmentsSaved = 0
  let idx = 0

  while (idx < moves.length) {
    const cur = moves[idx]

    // Find a maximal contiguous run of planar linear `cut` moves at identical Z and feed,
    // anchored by the preceding move's XY position.
    if (
      idx > 0 &&
      cur.kind === 'cut' &&
      !cur.arc &&
      Math.abs(cur.z - moves[idx - 1].z) < 1e-4
    ) {
      const runZ = cur.z
      const runFeed = cur.feed
      let runEnd = idx
      while (
        runEnd + 1 < moves.length &&
        moves[runEnd + 1].kind === 'cut' &&
        !moves[runEnd + 1].arc &&
        Math.abs(moves[runEnd + 1].z - runZ) < 1e-4 &&
        moves[runEnd + 1].feed === runFeed
      ) {
        runEnd++
      }

      const segCount = runEnd - idx + 1
      if (segCount >= 3) {
        // Build polyline points starting from anchor moves[idx - 1]
        const anchor = moves[idx - 1]
        const pts: Point2D[] = [{ x: anchor.x, y: anchor.y }]
        for (let k = idx; k <= runEnd; k++) {
          pts.push({ x: moves[k].x, y: moves[k].y })
        }

        // Greedy maximal arc fitting across pts[0..segCount]
        let pIdx = 0
        while (pIdx < segCount) {
          let bestEnd = -1
          let bestArc: ArcMoveMeta | null = null

          if (pIdx + 3 <= segCount) {
            // Try extending arc greedily while valid
            let testEnd = pIdx + 3
            while (testEnd <= segCount) {
              const fitted = tryFitArcSpan(pts, pIdx, testEnd, toleranceMm)
              if (fitted) {
                bestEnd = testEnd
                bestArc = fitted
                testEnd++
              } else {
                // Allow looking 1 step past in case 3-pt midpoint shifted slightly
                if (bestArc && testEnd + 1 <= segCount) {
                  const lookAhead = tryFitArcSpan(pts, pIdx, testEnd + 1, toleranceMm)
                  if (lookAhead) {
                    bestEnd = testEnd + 1
                    bestArc = lookAhead
                    testEnd += 2
                    continue
                  }
                }
                break
              }
            }
          }

          if (bestArc && bestEnd >= pIdx + 3) {
            const endMove = moves[idx + bestEnd - 1]
            out.push({
              kind: 'cut',
              x: endMove.x,
              y: endMove.y,
              z: runZ,
              feed: runFeed,
              arc: bestArc,
            })
            arcsFitted++
            segmentsSaved += bestEnd - pIdx - 1
            pIdx = bestEnd
          } else {
            out.push(moves[idx + pIdx])
            pIdx++
          }
        }

        idx = runEnd + 1
        continue
      }
    }

    out.push(cur)
    idx++
  }

  return { moves: out, arcsFitted, segmentsSaved }
}

/**
 * Simplify remaining consecutive planar G1 `cut` runs via Douglas-Peucker within `toleranceMm`
 * without disturbing fitted G2/G3 arcs, leads, plunges, rapids, or tabs.
 */
export function simplifyLinearCutRuns(
  moves: ToolMove[],
  toleranceMm = 0.015
): { moves: ToolMove[]; segmentsSaved: number } {
  if (moves.length < 4 || toleranceMm <= 1e-6) {
    return { moves, segmentsSaved: 0 }
  }

  const out: ToolMove[] = []
  let segmentsSaved = 0
  let idx = 0

  while (idx < moves.length) {
    const cur = moves[idx]
    if (
      idx > 0 &&
      cur.kind === 'cut' &&
      !cur.arc &&
      Math.abs(cur.z - moves[idx - 1].z) < 1e-4
    ) {
      const runZ = cur.z
      const runFeed = cur.feed
      let runEnd = idx
      while (
        runEnd + 1 < moves.length &&
        moves[runEnd + 1].kind === 'cut' &&
        !moves[runEnd + 1].arc &&
        Math.abs(moves[runEnd + 1].z - runZ) < 1e-4 &&
        moves[runEnd + 1].feed === runFeed
      ) {
        runEnd++
      }

      const segCount = runEnd - idx + 1
      if (segCount >= 2) {
        const anchor = moves[idx - 1]
        const pts: Point2D[] = [{ x: anchor.x, y: anchor.y }]
        for (let k = idx; k <= runEnd; k++) {
          pts.push({ x: moves[k].x, y: moves[k].y })
        }
        const simplified = simplifyOpenPolylineDP(pts, toleranceMm)
        for (let k = 1; k < simplified.length; k++) {
          out.push({
            kind: 'cut',
            x: simplified[k].x,
            y: simplified[k].y,
            z: runZ,
            feed: runFeed,
          })
        }
        segmentsSaved += Math.max(0, pts.length - simplified.length)
        idx = runEnd + 1
        continue
      }
    }

    out.push(cur)
    idx++
  }

  return { moves: out, segmentsSaved }
}

/**
 * Unified Mastercam-style Line/Arc Filter:
 * 1. Fit true G2/G3 arcs on high-resolution curved sections (if arcFitting=true)
 * 2. Simplify remaining straight/spline G1 runs via Douglas-Peucker within toleranceMm
 */
export function filterAndFitToolMoves(
  moves: ToolMove[],
  toleranceMm = 0.015,
  arcFitting = true
): ArcFitResult {
  if (toleranceMm <= 1e-6) {
    return { moves, arcsFitted: 0, segmentsSaved: 0 }
  }
  let working = moves
  let arcsFitted = 0
  let segmentsSaved = 0

  if (arcFitting) {
    const arcRes = fitArcsToToolMoves(working, toleranceMm)
    working = arcRes.moves
    arcsFitted = arcRes.arcsFitted
    segmentsSaved += arcRes.segmentsSaved
  }

  const dpRes = simplifyLinearCutRuns(working, toleranceMm)
  working = dpRes.moves
  segmentsSaved += dpRes.segmentsSaved

  return { moves: working, arcsFitted, segmentsSaved }
}

/**
 * Compute exact arc length of an arc move from `prev` to `move`.
 */
export function computeExactArcLength(prev: ToolMove, move: ToolMove): number {
  const arc = move.arc
  if (!arc || arc.radius <= EPSILON) {
    return Math.hypot(move.x - prev.x, move.y - prev.y, move.z - prev.z)
  }
  const startAng = Math.atan2(prev.y - arc.cy, prev.x - arc.cx)
  const endAng = Math.atan2(move.y - arc.cy, move.x - arc.cx)
  let sweep = endAng - startAng
  if (arc.cw) {
    while (sweep >= 0) sweep -= Math.PI * 2
    while (sweep < -Math.PI * 2 - EPSILON) sweep += Math.PI * 2
  } else {
    while (sweep <= 0) sweep += Math.PI * 2
    while (sweep > Math.PI * 2 + EPSILON) sweep -= Math.PI * 2
  }
  const xyArcLen = Math.abs(sweep) * arc.radius
  const dz = move.z - prev.z
  return Math.hypot(xyArcLen, dz)
}

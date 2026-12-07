import type { ContourLoop, OpenPathItem, Point2D } from './types'
import { dist2D } from './geometry'

export interface OptimizedOpenChain {
  id: string
  points: Point2D[]
  length: number
  sourceCount: number
}

export interface OpenPathOptimizationResult {
  chains: OptimizedOpenChain[]
  unoptimizedRapidMm: number
  optimizedRapidMm: number
  mergedSegments: number
  dedupedSegments: number
}

export interface ContourOptimizationResult<T> {
  ordered: T[]
  unoptimizedRapidMm: number
  optimizedRapidMm: number
}

interface GraphEdge {
  id: number
  u: number
  v: number
  /** Polyline vertices oriented from vertex u -> vertex v (includes both endpoints) */
  points: Point2D[]
  length: number
  used: boolean
}

/**
 * Non-repeating continuous chain extraction + shortest-time bidirectional TSP ordering
 * for open curves / engraving paths.
 *
 * Guarantees:
 * 1. Overlapping duplicate segments are deduplicated so the cutter NEVER re-cuts the same path.
 * 2. Connected edges are chained smoothly into single continuous strokes without lifting.
 * 3. When a branch/dead-end cannot continue without repeating an already-cut edge, the cutter
 *    cleanly breaks (lifts via G0) and jumps to the nearest unused segment start.
 * 4. Chain visit order and forward/reverse direction are optimized via Bidirectional Nearest-Neighbor
 *    + 2-Opt to minimize total rapid travel and machining time.
 */
export function chainOpenPathsNonRepeating(
  paths: OpenPathItem[],
  startPoint: Point2D = { x: 0, y: 0 },
  snapTol = 0.08
): OpenPathOptimizationResult {
  if (paths.length === 0) {
    return {
      chains: [],
      unoptimizedRapidMm: 0,
      optimizedRapidMm: 0,
      mergedSegments: 0,
      dedupedSegments: 0,
    }
  }

  // Baseline rapid travel in original input order
  const unoptimizedRapidMm = computeOpenRapidDistance(
    paths.map((p) => p.points),
    startPoint
  )

  // Step 1: Build spatial vertex table & atomic undirected edge list (deduplicating overlaps)
  const vertices: Point2D[] = []
  const edges: GraphEdge[] = []
  const edgeDedupKeys = new Set<string>()
  let rawSegCount = 0
  let dedupedSegments = 0

  const findOrAddVertex = (pt: Point2D): number => {
    for (let i = 0; i < vertices.length; i++) {
      if (dist2D(vertices[i], pt) <= snapTol) {
        return i
      }
    }
    vertices.push({ x: pt.x, y: pt.y })
    return vertices.length - 1
  }

  for (const path of paths) {
    const pts = path.points
    if (pts.length < 2) continue

    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1]
      const b = pts[i]
      const segLen = dist2D(a, b)
      if (segLen < 1e-4) continue
      rawSegCount++

      const u = findOrAddVertex(a)
      const v = findOrAddVertex(b)
      if (u === v) continue

      const key = u < v ? `${u}:${v}` : `${v}:${u}`
      if (edgeDedupKeys.has(key)) {
        dedupedSegments++
        continue
      }
      edgeDedupKeys.add(key)

      edges.push({
        id: edges.length,
        u,
        v,
        points: [vertices[u], vertices[v]],
        length: segLen,
        used: false,
      })
    }
  }

  if (edges.length === 0) {
    return {
      chains: [],
      unoptimizedRapidMm,
      optimizedRapidMm: 0,
      mergedSegments: 0,
      dedupedSegments,
    }
  }

  // Build adjacency list: vertex -> incident edge indices
  const adj: number[][] = Array.from({ length: vertices.length }, () => [])
  for (const e of edges) {
    adj[e.u].push(e.id)
    adj[e.v].push(e.id)
  }

  const unusedDegree = (vIdx: number): number => {
    let count = 0
    for (const eId of adj[vIdx]) {
      if (!edges[eId].used) count++
    }
    return count
  }

  // Step 2: Greedily extract maximal continuous non-repeating trails
  // Prefer starting at odd-degree vertices (endpoints / T-junctions) to minimize lifts
  const extractedChains: Point2D[][] = []
  let remainingEdges = edges.length
  let cursor: Point2D = { ...startPoint }

  while (remainingEdges > 0) {
    // Pick best starting vertex: odd-degree nearest to cursor, else any vertex with unused edges
    let startVert = -1
    let bestOddDist = Infinity
    let bestEvenVert = -1
    let bestEvenDist = Infinity

    for (let v = 0; v < vertices.length; v++) {
      const deg = unusedDegree(v)
      if (deg === 0) continue
      const d = dist2D(cursor, vertices[v])
      if (deg % 2 === 1) {
        if (d < bestOddDist) {
          bestOddDist = d
          startVert = v
        }
      } else if (d < bestEvenDist) {
        bestEvenDist = d
        bestEvenVert = v
      }
    }

    if (startVert < 0) {
      startVert = bestEvenVert
    }
    if (startVert < 0) break

    const trailPts: Point2D[] = [{ ...vertices[startVert] }]
    let curVert = startVert
    let prevDir: Point2D | null = null

    // Walk without ever repeating an edge
    while (true) {
      let bestEdgeId = -1
      let bestScore = -Infinity

      for (const eId of adj[curVert]) {
        const edge = edges[eId]
        if (edge.used) continue
        const nextVert = edge.u === curVert ? edge.v : edge.u
        const dx = vertices[nextVert].x - vertices[curVert].x
        const dy = vertices[nextVert].y - vertices[curVert].y
        const len = Math.hypot(dx, dy) || 1
        const ux = dx / len
        const uy = dy / len

        // Prefer smoothest continuation angle (dot product close to +1) so machine stays fast;
        // tie-break towards keeping odd-degree continuation alive
        let score = prevDir ? prevDir.x * ux + prevDir.y * uy : 0
        if (unusedDegree(nextVert) > 1) {
          score += 0.15
        }
        if (score > bestScore) {
          bestScore = score
          bestEdgeId = eId
        }
      }

      if (bestEdgeId < 0) {
        // Dead-end reached without repeating any edge -> cleanly lift/break!
        break
      }

      const chosen = edges[bestEdgeId]
      chosen.used = true
      remainingEdges--

      const nextVert = chosen.u === curVert ? chosen.v : chosen.u
      const pFrom = vertices[curVert]
      const pTo = vertices[nextVert]
      const dx = pTo.x - pFrom.x
      const dy = pTo.y - pFrom.y
      const len = Math.hypot(dx, dy) || 1
      prevDir = { x: dx / len, y: dy / len }

      trailPts.push({ ...pTo })
      curVert = nextVert
    }

    if (trailPts.length >= 2) {
      extractedChains.push(trailPts)
      cursor = trailPts[trailPts.length - 1]
    }
  }

  // Step 3: Bidirectional Nearest-Neighbor + 2-Opt ordering to minimize rapid travel time
  const orderedPolylines = optimizeOpenChainsBidirectionalTsp(extractedChains, startPoint)
  const optimizedRapidMm = computeOpenRapidDistance(orderedPolylines, startPoint)

  const chains: OptimizedOpenChain[] = orderedPolylines.map((pts, idx) => ({
    id: `opt-open-${idx + 1}`,
    points: pts,
    length: Math.round(computePolylineLen(pts) * 1000) / 1000,
    sourceCount: Math.max(1, pts.length - 1),
  }))

  return {
    chains,
    unoptimizedRapidMm: Math.round(unoptimizedRapidMm * 100) / 100,
    optimizedRapidMm: Math.round(optimizedRapidMm * 100) / 100,
    mergedSegments: Math.max(0, rawSegCount - dedupedSegments - chains.length),
    dedupedSegments,
  }
}

/**
 * Bidirectional Nearest-Neighbor + 2-Opt + Orientation-Flip optimizer for open chains.
 */
function optimizeOpenChainsBidirectionalTsp(
  chains: Point2D[][],
  startPoint: Point2D
): Point2D[][] {
  if (chains.length <= 1) return chains

  // 1. Greedy bidirectional nearest-neighbor
  const remaining = chains.map((pts) => pts)
  const tour: Point2D[][] = []
  let cur: Point2D = { ...startPoint }

  while (remaining.length > 0) {
    let bestIdx = 0
    let bestDist = Infinity
    let reverse = false

    for (let i = 0; i < remaining.length; i++) {
      const c = remaining[i]
      const dStart = dist2D(cur, c[0])
      if (dStart < bestDist) {
        bestDist = dStart
        bestIdx = i
        reverse = false
      }
      const dEnd = dist2D(cur, c[c.length - 1])
      if (dEnd < bestDist) {
        bestDist = dEnd
        bestIdx = i
        reverse = true
      }
    }

    const picked = remaining.splice(bestIdx, 1)[0]
    const oriented = reverse ? [...picked].reverse() : picked
    tour.push(oriented)
    cur = oriented[oriented.length - 1]
  }

  // 2. Local search: single-chain orientation flips & 2-opt segment reversals
  const n = tour.length
  if (n > 2 && n <= 400) {
    let improved = true
    let iter = 0
    while (improved && iter < 25) {
      improved = false
      iter++

      // Pass A: try flipping individual chain direction
      for (let i = 0; i < n; i++) {
        const prevEnd = i === 0 ? startPoint : tour[i - 1][tour[i - 1].length - 1]
        const nextStart = i + 1 < n ? tour[i + 1][0] : null
        const cStart = tour[i][0]
        const cEnd = tour[i][tour[i].length - 1]

        const curCost =
          dist2D(prevEnd, cStart) + (nextStart ? dist2D(cEnd, nextStart) : 0)
        const flipCost =
          dist2D(prevEnd, cEnd) + (nextStart ? dist2D(cStart, nextStart) : 0)

        if (flipCost + 1e-4 < curCost) {
          tour[i] = [...tour[i]].reverse()
          improved = true
        }
      }

      // Pass B: 2-Opt subsequence reversal (also reverses each chain inside the reversed block)
      for (let i = 0; i < n - 1; i++) {
        for (let j = i + 1; j < n; j++) {
          const prevEnd = i === 0 ? startPoint : tour[i - 1][tour[i - 1].length - 1]
          const nextStart = j + 1 < n ? tour[j + 1][0] : null

          const aStart = tour[i][0]
          const bEnd = tour[j][tour[j].length - 1]
          const oldCost =
            dist2D(prevEnd, aStart) + (nextStart ? dist2D(bEnd, nextStart) : 0)
          const newCost =
            dist2D(prevEnd, bEnd) + (nextStart ? dist2D(aStart, nextStart) : 0)

          if (newCost + 1e-4 < oldCost) {
            const sub = tour.slice(i, j + 1).reverse().map((c) => [...c].reverse())
            tour.splice(i, j - i + 1, ...sub)
            improved = true
          }
        }
      }
    }
  }

  return tour
}

/**
 * Shortest-time TSP optimizer (Nearest-Neighbor + 2-Opt) for arbitrary 2D located items
 * (closed contours, holes, or drill points).
 */
export function optimizeItemsMinTime<T>(
  items: T[],
  getPoint: (item: T) => Point2D,
  startPoint: Point2D = { x: 0, y: 0 }
): ContourOptimizationResult<T> {
  if (items.length <= 1) {
    const d = items.length === 1 ? dist2D(startPoint, getPoint(items[0])) : 0
    return {
      ordered: [...items],
      unoptimizedRapidMm: Math.round(d * 100) / 100,
      optimizedRapidMm: Math.round(d * 100) / 100,
    }
  }

  const pts = items.map(getPoint)
  const unoptimizedRapidMm = computePointTourDistance(pts, startPoint)

  // Step 1: Greedy Nearest-Neighbor from startPoint
  const used = new Array<boolean>(items.length).fill(false)
  const order: number[] = []
  let cur: Point2D = { ...startPoint }

  for (let step = 0; step < items.length; step++) {
    let bestIdx = -1
    let bestDist = Infinity
    for (let i = 0; i < items.length; i++) {
      if (used[i]) continue
      const d = dist2D(cur, pts[i])
      if (d < bestDist) {
        bestDist = d
        bestIdx = i
      }
    }
    if (bestIdx >= 0) {
      used[bestIdx] = true
      order.push(bestIdx)
      cur = pts[bestIdx]
    }
  }

  // Step 2: 2-Opt local refinement (open tour starting from startPoint)
  const n = order.length
  if (n > 2 && n <= 600) {
    let improved = true
    let iter = 0
    while (improved && iter < 30) {
      improved = false
      iter++
      for (let i = 0; i < n - 1; i++) {
        for (let j = i + 1; j < n; j++) {
          const prevPt = i === 0 ? startPoint : pts[order[i - 1]]
          const nextPt = j + 1 < n ? pts[order[j + 1]] : null
          const pI = pts[order[i]]
          const pJ = pts[order[j]]

          const oldCost = dist2D(prevPt, pI) + (nextPt ? dist2D(pJ, nextPt) : 0)
          const newCost = dist2D(prevPt, pJ) + (nextPt ? dist2D(pI, nextPt) : 0)

          if (newCost + 1e-4 < oldCost) {
            let l = i
            let r = j
            while (l < r) {
              const tmp = order[l]
              order[l] = order[r]
              order[r] = tmp
              l++
              r--
            }
            improved = true
          }
        }
      }
    }
  }

  const ordered = order.map((idx) => items[idx])
  const optimizedRapidMm = computePointTourDistance(
    ordered.map(getPoint),
    startPoint
  )

  return {
    ordered,
    unoptimizedRapidMm: Math.round(unoptimizedRapidMm * 100) / 100,
    optimizedRapidMm: Math.round(optimizedRapidMm * 100) / 100,
  }
}

export function getLoopCentroid(loop: ContourLoop): Point2D {
  return {
    x: (loop.bbox.minX + loop.bbox.maxX) * 0.5,
    y: (loop.bbox.minY + loop.bbox.maxY) * 0.5,
  }
}

function computePolylineLen(pts: Point2D[]): number {
  let len = 0
  for (let i = 1; i < pts.length; i++) {
    len += dist2D(pts[i - 1], pts[i])
  }
  return len
}

function computeOpenRapidDistance(polylines: Point2D[][], startPoint: Point2D): number {
  let total = 0
  let cur = startPoint
  for (const poly of polylines) {
    if (poly.length === 0) continue
    total += dist2D(cur, poly[0])
    cur = poly[poly.length - 1]
  }
  return total
}

function computePointTourDistance(pts: Point2D[], startPoint: Point2D): number {
  let total = 0
  let cur = startPoint
  for (const p of pts) {
    total += dist2D(cur, p)
    cur = p
  }
  return total
}

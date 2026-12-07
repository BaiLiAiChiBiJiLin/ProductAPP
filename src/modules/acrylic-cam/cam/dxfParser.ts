import DxfParser from 'dxf-parser'
import type {
  BoundingBox,
  ContourLoop,
  DxfEntityStats,
  FrameMode,
  OpenPathItem,
  OriginMode,
  ParsedDxfResult,
  Point2D,
} from './types'
import {
  classifyContourShape,
  cleanPolygonPoints,
  computeBoundingBox,
  computeSignedArea,
  DEFAULT_CHORD_TOLERANCE,
  discretizeArc,
  discretizeBSpline,
  discretizeBulgeSegment,
  discretizeCircle,
  discretizeEllipse,
  dist2D,
  ensureWinding,
  isLoopInsideLoop,
  mergeBoundingBoxes,
  pointsEqual,
} from './geometry'

interface DxfPointLike {
  x: number
  y: number
  z?: number
}

interface DxfVertexLike extends DxfPointLike {
  bulge?: number
}

interface DxfEntityLike {
  type: string
  // CIRCLE / ARC / ELLIPSE
  center?: DxfPointLike
  radius?: number
  startAngle?: number
  endAngle?: number
  majorAxisEndPoint?: DxfPointLike
  axisRatio?: number
  // LWPOLYLINE / POLYLINE / LINE
  vertices?: DxfVertexLike[]
  shape?: boolean
  closed?: boolean
  // SPLINE
  controlPoints?: DxfPointLike[]
  fitPoints?: DxfPointLike[]
  knotValues?: number[]
  degreeOfSplineCurve?: number
  periodic?: boolean
  // INSERT
  name?: string
  position?: DxfPointLike
  xScale?: number
  yScale?: number
  rotation?: number
  columnCount?: number
  rowCount?: number
  columnSpacing?: number
  rowSpacing?: number
  // OCS normal / extrusion
  extrusionDirectionX?: number
  extrusionDirectionY?: number
  extrusionDirectionZ?: number
  extrusionDirection?: DxfPointLike
  normalVector?: DxfPointLike
  layer?: string
}

interface DxfBlockLike {
  name?: string
  position?: DxfPointLike
  entities?: DxfEntityLike[]
}

interface ParsedDxfRaw {
  entities?: DxfEntityLike[]
  blocks?: Record<string, DxfBlockLike>
}

interface RawClosedPolygon {
  points: Point2D[]
  layer: string
}

interface RawOpenChain {
  points: Point2D[]
  entityCount: number
  layer: string
}

/** 2D affine matrix: [a, b, c, d, tx, ty] => x' = a*x + c*y + tx, y' = b*x + d*y + ty */
interface Matrix2D {
  a: number
  b: number
  c: number
  d: number
  tx: number
  ty: number
}

const IDENTITY_MATRIX: Matrix2D = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 }

function multiplyMatrix(m1: Matrix2D, m2: Matrix2D): Matrix2D {
  return {
    a: m1.a * m2.a + m1.c * m2.b,
    b: m1.b * m2.a + m1.d * m2.b,
    c: m1.a * m2.c + m1.c * m2.d,
    d: m1.b * m2.c + m1.d * m2.d,
    tx: m1.a * m2.tx + m1.c * m2.ty + m1.tx,
    ty: m1.b * m2.tx + m1.d * m2.ty + m1.ty,
  }
}

function applyMatrix(pt: Point2D, m: Matrix2D): Point2D {
  return {
    x: m.a * pt.x + m.c * pt.y + m.tx,
    y: m.b * pt.x + m.d * pt.y + m.ty,
  }
}

function applyMatrixToPoints(pts: Point2D[], m: Matrix2D): Point2D[] {
  if (m === IDENTITY_MATRIX) return pts
  return pts.map((p) => applyMatrix(p, m))
}

function isMirroredOcs(entity: DxfEntityLike): boolean {
  const z =
    entity.extrusionDirectionZ ??
    entity.extrusionDirection?.z ??
    entity.normalVector?.z
  return typeof z === 'number' && z < -0.5
}

function applyOcsMirrorIfNeeded(pts: Point2D[], mirrored: boolean): Point2D[] {
  if (!mirrored) return pts
  // AutoCAD Arbitrary Axis Algorithm: normal (0,0,-1) maps OCS (x,y) -> WCS (-x, y)
  return pts.map((p) => ({ x: -p.x, y: p.y }))
}

const CHAIN_STITCH_TOLERANCE = 0.08 // mm primary endpoint stitching tolerance
const CHAIN_CLOSE_FALLBACK_TOLERANCE = 0.25 // mm snap tolerance for almost-closed CAD splines
const MIN_LOOP_AREA = 0.05 // mm^2 minimum valid closed contour area
const MAX_INSERT_DEPTH = 12

/**
 * Parse a DXF string, extract CIRCLE / LWPOLYLINE / POLYLINE / LINE / ARC / SPLINE / ELLIPSE
 * and expand INSERT block references, discretize curves with <= 0.05mm chord error,
 * stitch connected open primitives into closed loops, filter non-closed auxiliary lines,
 * normalize origin, and classify outer vs hole contours.
 */
export function parseDxfContent(
  dxfText: string,
  originMode: OriginMode = 'bottom-left',
  chordTolerance = DEFAULT_CHORD_TOLERANCE,
  frameMode: FrameMode = 'auto',
  minOuterPartSize = 0
): ParsedDxfResult {
  const warnings: string[] = []
  const stats: DxfEntityStats = {
    total: 0,
    circle: 0,
    lwpolyline: 0,
    polyline: 0,
    line: 0,
    arc: 0,
    spline: 0,
    ellipse: 0,
    insert: 0,
    unsupported: 0,
    unsupportedTypes: {},
    filteredOpen: 0,
  }

  const parser = new DxfParser()
  let parsed: ParsedDxfRaw | null = null
  try {
    parsed = parser.parseSync(dxfText) as ParsedDxfRaw | null
  } catch (err) {
    throw new Error(`DXF 解析失败: ${err instanceof Error ? err.message : String(err)}`)
  }

  const entities = parsed?.entities ?? []
  const blocks = parsed?.blocks ?? {}

  const closedPolygons: RawClosedPolygon[] = []
  const openChains: RawOpenChain[] = []
  const layerSet = new Set<string>()

  function processEntityList(
    list: DxfEntityLike[],
    transform: Matrix2D,
    depth: number,
    inheritedLayer = '0'
  ) {
    for (const entity of list) {
      stats.total++
      const rawLayer = (entity.layer ?? '').trim()
      const layer = rawLayer && rawLayer !== '0' ? rawLayer : inheritedLayer || '0'
      layerSet.add(layer)

      switch (entity.type) {
        case 'CIRCLE': {
          stats.circle++
          if (entity.center && typeof entity.radius === 'number' && entity.radius > 0) {
            let pts = discretizeCircle(
              entity.center.x,
              entity.center.y,
              entity.radius,
              chordTolerance
            )
            pts = applyOcsMirrorIfNeeded(pts, isMirroredOcs(entity))
            pts = applyMatrixToPoints(pts, transform)
            if (pts.length >= 3) {
              closedPolygons.push({ points: pts, layer })
            }
          }
          break
        }

        case 'LWPOLYLINE':
        case 'POLYLINE': {
          if (entity.type === 'LWPOLYLINE') stats.lwpolyline++
          else stats.polyline++

          const verts = entity.vertices ?? []
          if (verts.length < 2) {
            stats.filteredOpen++
            break
          }

          const explicitClosed = Boolean(entity.shape || entity.closed)
          const implicitClosed =
            verts.length >= 3 &&
            pointsEqual(
              { x: verts[0].x, y: verts[0].y },
              { x: verts[verts.length - 1].x, y: verts[verts.length - 1].y },
              CHAIN_STITCH_TOLERANCE
            )
          const isClosed = explicitClosed || implicitClosed

          let pts = expandPolylineVertices(verts, explicitClosed, chordTolerance)
          pts = applyOcsMirrorIfNeeded(pts, isMirroredOcs(entity))
          pts = applyMatrixToPoints(pts, transform)

          if (isClosed) {
            const cleaned = cleanPolygonPoints(pts, true, 1e-4)
            if (cleaned.length >= 3) {
              closedPolygons.push({ points: cleaned, layer })
            } else {
              stats.filteredOpen++
            }
          } else {
            const cleaned = cleanPolygonPoints(pts, false, 1e-4)
            if (cleaned.length >= 2) {
              openChains.push({ points: cleaned, entityCount: 1, layer })
            } else {
              stats.filteredOpen++
            }
          }
          break
        }

        case 'LINE': {
          stats.line++
          const verts = entity.vertices ?? []
          if (verts.length >= 2) {
            const p1 = applyMatrix({ x: verts[0].x, y: verts[0].y }, transform)
            const p2 = applyMatrix({ x: verts[1].x, y: verts[1].y }, transform)
            if (!pointsEqual(p1, p2, 1e-5)) {
              openChains.push({ points: [p1, p2], entityCount: 1, layer })
            } else {
              stats.filteredOpen++
            }
          } else {
            stats.filteredOpen++
          }
          break
        }

        case 'ARC': {
          stats.arc++
          if (
            entity.center &&
            typeof entity.radius === 'number' &&
            entity.radius > 0 &&
            typeof entity.startAngle === 'number' &&
            typeof entity.endAngle === 'number'
          ) {
            // dxf-parser converts DXF ARC startAngle & endAngle to radians (CCW in OCS)
            let pts = discretizeArc(
              entity.center.x,
              entity.center.y,
              entity.radius,
              entity.startAngle,
              entity.endAngle,
              true,
              chordTolerance,
              true
            )
            pts = applyOcsMirrorIfNeeded(pts, isMirroredOcs(entity))
            pts = applyMatrixToPoints(pts, transform)

            if (pts.length >= 2) {
              if (
                pts.length >= 4 &&
                pointsEqual(pts[0], pts[pts.length - 1], CHAIN_STITCH_TOLERANCE)
              ) {
                const cleaned = cleanPolygonPoints(pts, true, 1e-4)
                if (cleaned.length >= 3) {
                  closedPolygons.push({ points: cleaned, layer })
                }
              } else {
                openChains.push({ points: pts, entityCount: 1, layer })
              }
            }
          } else {
            stats.filteredOpen++
          }
          break
        }

        case 'SPLINE': {
          stats.spline++
          const ctrlPts: Point2D[] = (entity.controlPoints ?? []).map((p) => ({ x: p.x, y: p.y }))
          const fitPts: Point2D[] = (entity.fitPoints ?? []).map((p) => ({ x: p.x, y: p.y }))

          let pts: Point2D[] = []
          if (ctrlPts.length >= 2) {
            const degree = Math.max(1, Math.min(entity.degreeOfSplineCurve ?? 3, ctrlPts.length - 1))
            let effectiveCtrl = ctrlPts
            let effectiveKnots = entity.knotValues

            const endpointsCoincide = pointsEqual(ctrlPts[0], ctrlPts[ctrlPts.length - 1], 1e-4)
            const isClampedStart =
              effectiveKnots &&
              effectiveKnots.length > degree &&
              Math.abs(effectiveKnots[degree] - effectiveKnots[0]) < 1e-6

            if ((entity.closed || entity.periodic) && ctrlPts.length >= 3 && !endpointsCoincide) {
              if (!isClampedStart) {
                // Periodic unclamped closed B-spline: wrap first `degree` control points
                effectiveCtrl = [...ctrlPts, ...ctrlPts.slice(0, degree)]
                const m = effectiveCtrl.length + degree + 1
                effectiveKnots = Array.from({ length: m }, (_, i) => i)
              } else {
                // Clamped closed spline missing final closing control point
                effectiveCtrl = [...ctrlPts, ctrlPts[0]]
                effectiveKnots = undefined
              }
            }
            pts = discretizeBSpline(effectiveCtrl, degree, effectiveKnots, chordTolerance)
          } else if (fitPts.length >= 2) {
            pts = fitPts
          }

          pts = applyMatrixToPoints(pts, transform)
          const cleanedOpen = cleanPolygonPoints(pts, false, 1e-4)

          if (cleanedOpen.length < 2) {
            stats.filteredOpen++
            break
          }

          const isClosed =
            Boolean(entity.closed || entity.periodic) ||
            (cleanedOpen.length >= 4 &&
              pointsEqual(
                cleanedOpen[0],
                cleanedOpen[cleanedOpen.length - 1],
                CHAIN_STITCH_TOLERANCE
              ))

          if (isClosed) {
            const cleanedClosed = cleanPolygonPoints(cleanedOpen, true, 1e-4)
            if (cleanedClosed.length >= 3) {
              closedPolygons.push({ points: cleanedClosed, layer })
            } else {
              stats.filteredOpen++
            }
          } else {
            openChains.push({ points: cleanedOpen, entityCount: 1, layer })
          }
          break
        }

        case 'ELLIPSE': {
          stats.ellipse++
          if (entity.center && entity.majorAxisEndPoint) {
            const { points, isFullClosed } = discretizeEllipse(
              entity.center.x,
              entity.center.y,
              entity.majorAxisEndPoint.x,
              entity.majorAxisEndPoint.y,
              entity.axisRatio ?? 1,
              entity.startAngle ?? 0,
              entity.endAngle ?? Math.PI * 2,
              chordTolerance
            )
            let pts = applyOcsMirrorIfNeeded(points, isMirroredOcs(entity))
            pts = applyMatrixToPoints(pts, transform)

            if (isFullClosed || (pts.length >= 4 && pointsEqual(pts[0], pts[pts.length - 1], CHAIN_STITCH_TOLERANCE))) {
              const cleaned = cleanPolygonPoints(pts, true, 1e-4)
              if (cleaned.length >= 3) {
                closedPolygons.push({ points: cleaned, layer })
              } else {
                stats.filteredOpen++
              }
            } else if (pts.length >= 2) {
              const cleaned = cleanPolygonPoints(pts, false, 1e-4)
              if (cleaned.length >= 2) {
                openChains.push({ points: cleaned, entityCount: 1, layer })
              } else {
                stats.filteredOpen++
              }
            } else {
              stats.filteredOpen++
            }
          } else {
            stats.filteredOpen++
          }
          break
        }

        case 'INSERT': {
          stats.insert++
          if (depth >= MAX_INSERT_DEPTH) {
            warnings.push(`块引用 ${entity.name ?? ''} 嵌套层数过深，已跳过。`)
            break
          }
          const block = entity.name ? blocks[entity.name] : undefined
          if (!block || !block.entities || block.entities.length === 0) {
            break
          }

          const sx = entity.xScale ?? 1
          const sy = entity.yScale ?? 1
          const rad = ((entity.rotation ?? 0) * Math.PI) / 180
          const cos = Math.cos(rad)
          const sin = Math.sin(rad)

          const baseX = block.position?.x ?? 0
          const baseY = block.position?.y ?? 0
          const posX = entity.position?.x ?? 0
          const posY = entity.position?.y ?? 0

          const cols = Math.max(1, entity.columnCount ?? 1)
          const rows = Math.max(1, entity.rowCount ?? 1)
          const colStep = entity.columnSpacing ?? 0
          const rowStep = entity.rowSpacing ?? 0

          for (let r = 0; r < rows; r++) {
            for (let c = 0; c < cols; c++) {
              const localShiftX = c * colStep
              const localShiftY = r * rowStep
              const tx =
                posX +
                (localShiftX * cos - localShiftY * sin) -
                (baseX * sx * cos - baseY * sy * sin)
              const ty =
                posY +
                (localShiftX * sin + localShiftY * cos) -
                (baseX * sx * sin + baseY * sy * cos)

              const instMatrix: Matrix2D = {
                a: sx * cos,
                b: sx * sin,
                c: -sy * sin,
                d: sy * cos,
                tx,
                ty,
              }
              const composed = multiplyMatrix(transform, instMatrix)
              processEntityList(block.entities, composed, depth + 1, layer)
            }
          }
          break
        }

        default: {
          stats.unsupported++
          const tName = entity.type || 'UNKNOWN'
          stats.unsupportedTypes[tName] = (stats.unsupportedTypes[tName] ?? 0) + 1
          break
        }
      }
    }
  }

  processEntityList(entities, IDENTITY_MATRIX, 0)

  // Stitch connected open chains (LINE, ARC, SPLINE, ELLIPSE arc, open LWPOLYLINE) into closed loops
  // while preserving any remaining open chains for open-curve / engraving operations.
  const { stitchedLoops, remainingOpenChains, unclosedEntityCount } = stitchOpenChainsIntoLoops(
    openChains,
    CHAIN_STITCH_TOLERANCE,
    CHAIN_CLOSE_FALLBACK_TOLERANCE
  )
  stats.filteredOpen += unclosedEntityCount
  closedPolygons.push(...stitchedLoops)

  // Filter degenerate / near-zero-area polygons
  const validPolygons: RawClosedPolygon[] = []
  for (const poly of closedPolygons) {
    const cleaned = cleanPolygonPoints(poly.points, true, 1e-4)
    if (cleaned.length < 3) continue
    const area = Math.abs(computeSignedArea(cleaned))
    if (area < MIN_LOOP_AREA) {
      stats.filteredOpen++
      continue
    }
    validPolygons.push({ points: cleaned, layer: poly.layer })
  }

  const layers = Array.from(layerSet).sort((a, b) => a.localeCompare(b))

  if (validPolygons.length === 0 && remainingOpenChains.length === 0) {
    const emptyBox: BoundingBox = { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 }
    warnings.push('未在 DXF 中找到任何有效几何图元（闭合轮廓或开放曲线）。')
    appendUnsupportedWarning(warnings, stats)
    return {
      loops: [],
      outerLoops: [],
      holeLoops: [],
      openPaths: [],
      layers,
      sheetFrameLoop: null,
      ignoredSmallLoops: [],
      originalBBox: emptyBox,
      normalizedBBox: emptyBox,
      offsetApplied: { x: 0, y: 0 },
      originMode,
      stats,
      warnings,
    }
  }

  // Compute global bounding box (prefer closed polygons so stray open construction lines don't shift part origin)
  const rawBoxes =
    validPolygons.length > 0
      ? validPolygons.map((p) => computeBoundingBox(p.points))
      : remainingOpenChains.map((c) => computeBoundingBox(c.points))
  const originalBBox = mergeBoundingBoxes(rawBoxes)

  const shiftX =
    originMode === 'original'
      ? 0
      : originMode === 'center'
        ? -(originalBBox.minX + originalBBox.maxX) / 2
        : -originalBBox.minX
  const shiftY =
    originMode === 'original'
      ? 0
      : originMode === 'center'
        ? -(originalBBox.minY + originalBBox.maxY) / 2
        : -originalBBox.minY

  const shiftedPolygons = validPolygons.map((poly) => ({
    layer: poly.layer,
    points: poly.points.map((pt) => ({
      x: roundCoord(pt.x + shiftX),
      y: roundCoord(pt.y + shiftY),
    })),
  }))

  // Build preliminary loop structures sorted by area descending (largest outer loops first)
  const prelim = shiftedPolygons
    .map((poly) => {
      const signedArea = computeSignedArea(poly.points)
      return {
        points: poly.points,
        layer: poly.layer,
        area: Math.abs(signedArea),
        signedArea,
        bbox: computeBoundingBox(poly.points),
      }
    })
    .sort((a, b) => b.area - a.area)

  // Classify containment hierarchy
  const parentIndices: number[] = new Array(prelim.length).fill(-1)
  const depths: number[] = new Array(prelim.length).fill(0)

  for (let i = 0; i < prelim.length; i++) {
    let directParent = -1
    let containmentCount = 0
    for (let j = 0; j < i; j++) {
      if (isLoopInsideLoop(prelim[i].points, prelim[i].bbox, prelim[j].points, prelim[j].bbox)) {
        directParent = j
        containmentCount++
      }
    }
    parentIndices[i] = directParent
    depths[i] = containmentCount
  }

  // Auto-detect enclosing material sheet border frame (e.g. 297x400mm nested sheet border)
  let sheetFrameIdx = -1
  if (frameMode === 'auto' && prelim.length >= 2) {
    const topLevelIndices = depths
      .map((d, idx) => (d === 0 ? idx : -1))
      .filter((idx) => idx >= 0)

    if (topLevelIndices.length === 1) {
      const rootIdx = topLevelIndices[0]
      const root = prelim[rootIdx]
      const rectArea = Math.max(1e-6, root.bbox.width * root.bbox.height)
      const rectangularity = root.area / rectArea
      const isRectangular = rectangularity >= 0.965
      const maxDim = Math.max(root.bbox.width, root.bbox.height)

      const hasDepth2 = depths.some((d) => d >= 2)
      const directChildren = prelim.filter((_, idx) => parentIndices[idx] === rootIdx)
      const substantialChildren = directChildren.filter(
        (c) => Math.max(c.bbox.width, c.bbox.height) >= 15
      )

      // Rule A: Rectangular outer loop containing 3-level hierarchy (Frame -> Parts -> Holes)
      // Rule B: Large rectangular sheet border (>= 120mm) containing >= 2 substantial nested parts (>= 15mm)
      if (isRectangular && (hasDepth2 || (maxDim >= 120 && substantialChildren.length >= 2))) {
        sheetFrameIdx = rootIdx
      }
    }
  }

  let sheetFrameLoop: ContourLoop | null = null
  const activeIndices: number[] = []
  for (let i = 0; i < prelim.length; i++) {
    if (i === sheetFrameIdx) {
      const framePts = ensureWinding(prelim[i].points, true)
      const signedArea = computeSignedArea(framePts)
      sheetFrameLoop = {
        id: 'sheet-frame',
        points: framePts,
        area: Math.abs(signedArea),
        signedArea,
        bbox: computeBoundingBox(framePts),
        role: 'outer',
        depth: 0,
        parentId: null,
        layer: prelim[i].layer,
      }
    } else {
      activeIndices.push(i)
    }
  }

  // Map old prelim index -> new loops array index
  const oldToNewIdx = new Map<number, number>()
  activeIndices.forEach((oldIdx, newIdx) => oldToNewIdx.set(oldIdx, newIdx))

  const loops: ContourLoop[] = activeIndices.map((oldIdx, newIdx) => {
    const item = prelim[oldIdx]
    const depth = sheetFrameIdx >= 0 ? Math.max(0, depths[oldIdx] - 1) : depths[oldIdx]
    const role = depth === 0 ? 'outer' : 'hole'
    const normalizedPoints = ensureWinding(item.points, role === 'outer')
    const signedArea = computeSignedArea(normalizedPoints)
    const area = Math.abs(signedArea)
    const shapeInfo = classifyContourShape(normalizedPoints, area)
    return {
      id: `${role}-${newIdx + 1}`,
      points: normalizedPoints,
      area,
      signedArea,
      bbox: computeBoundingBox(normalizedPoints),
      role,
      shape: shapeInfo.shape,
      obbShort: shapeInfo.obbShort,
      obbLong: shapeInfo.obbLong,
      depth,
      parentId: null,
      layer: item.layer,
    }
  })

  for (let newIdx = 0; newIdx < activeIndices.length; newIdx++) {
    const oldIdx = activeIndices[newIdx]
    const oldParent = parentIndices[oldIdx]
    if (oldParent >= 0 && oldParent !== sheetFrameIdx) {
      const mappedParent = oldToNewIdx.get(oldParent)
      if (mappedParent !== undefined) {
        loops[newIdx].parentId = loops[mappedParent].id
      }
    }
  }

  // Optionally filter out tiny top-level outer loops (e.g. Ø3mm UV printer registration marks)
  const rawOuterLoops = loops.filter((l) => l.role === 'outer')
  const ignoredSmallLoops: ContourLoop[] = []
  const keptOuterLoops: ContourLoop[] = []
  for (const loop of rawOuterLoops) {
    const maxDim = Math.max(loop.bbox.width, loop.bbox.height)
    if (minOuterPartSize > 0 && maxDim < minOuterPartSize) {
      ignoredSmallLoops.push(loop)
    } else {
      keptOuterLoops.push(loop)
    }
  }

  // Sort multiple outer loops in serpentine nearest-neighbor order.
  // In mark-dot (Mastercam/Fanuc sheet) mode, start from bottom-right column going up,
  // then serpentine column-by-column right-to-left to match Mastercam production order.
  let outerLoops = sortLoopsSpatially(keptOuterLoops, originMode === 'mark-dot')
  const ignoredIds = new Set(ignoredSmallLoops.map((l) => l.id))
  let holeLoops = loops.filter((l) => l.role === 'hole' && (!l.parentId || !ignoredIds.has(l.parentId)))

  // Build shifted open paths for engraving / open-curve operations
  let openPaths: OpenPathItem[] = remainingOpenChains
    .map((chain, idx) => {
      const pts = chain.points.map((pt) => ({
        x: roundCoord(pt.x + shiftX),
        y: roundCoord(pt.y + shiftY),
      }))
      const length = computeOpenPolylineLength(pts)
      return {
        id: `open-${idx + 1}`,
        points: pts,
        bbox: computeBoundingBox(pts),
        length: roundCoord(length),
        layer: chain.layer,
        entityCount: chain.entityCount,
      }
    })
    .filter((item) => item.points.length >= 2 && item.length > 0.05)

  // If originMode === 'mark-dot' and UV/CCD registration dots were detected,
  // shift all geometry so the bottom-leftmost registration dot center aligns exactly to (0, 0).
  let finalShiftX = shiftX
  let finalShiftY = shiftY
  let markDotApplied = false

  if (originMode === 'mark-dot' && ignoredSmallLoops.length > 0) {
    const sortedDots = [...ignoredSmallLoops].sort((a, b) => {
      const ax = (a.bbox.minX + a.bbox.maxX) * 0.5
      const bx = (b.bbox.minX + b.bbox.maxX) * 0.5
      if (Math.abs(ax - bx) > 20) return ax - bx
      const ay = (a.bbox.minY + a.bbox.maxY) * 0.5
      const by = (b.bbox.minY + b.bbox.maxY) * 0.5
      return ay - by
    })
    const refDot = sortedDots[0]
    const dx = -roundCoord((refDot.bbox.minX + refDot.bbox.maxX) * 0.5)
    const dy = -roundCoord((refDot.bbox.minY + refDot.bbox.maxY) * 0.5)

    const shiftLoop = (loop: ContourLoop): ContourLoop => {
      const pts = loop.points.map((p) => ({
        x: roundCoord(p.x + dx),
        y: roundCoord(p.y + dy),
      }))
      return { ...loop, points: pts, bbox: computeBoundingBox(pts) }
    }

    outerLoops = outerLoops.map(shiftLoop)
    holeLoops = holeLoops.map(shiftLoop)
    openPaths = openPaths.map((op) => {
      const pts = op.points.map((p) => ({
        x: roundCoord(p.x + dx),
        y: roundCoord(p.y + dy),
      }))
      return { ...op, points: pts, bbox: computeBoundingBox(pts) }
    })
    for (let i = 0; i < ignoredSmallLoops.length; i++) {
      ignoredSmallLoops[i] = shiftLoop(ignoredSmallLoops[i])
    }
    if (sheetFrameLoop) {
      sheetFrameLoop = shiftLoop(sheetFrameLoop)
    }
    finalShiftX = roundCoord(finalShiftX + dx)
    finalShiftY = roundCoord(finalShiftY + dy)
    markDotApplied = true
  }

  const activeLoops = [...outerLoops, ...holeLoops]

  const normalizedBBox = sheetFrameLoop
    ? sheetFrameLoop.bbox
    : activeLoops.length > 0
      ? mergeBoundingBoxes(activeLoops.map((l) => l.bbox))
      : mergeBoundingBoxes(openPaths.map((p) => p.bbox))

  if (markDotApplied) {
    warnings.push('已自动以左下角定位圆点（Mark点）圆心作为坐标原点 (0, 0)。')
  } else if (originMode === 'mark-dot') {
    warnings.push('未检测到小尺寸定位圆点，已自动回退为板材/图形左下角归零 (0, 0)。')
  }
  if (sheetFrameLoop) {
    warnings.push(
      `已自动识别并忽略最外层板材外框 (${sheetFrameLoop.bbox.width.toFixed(1)} × ${sheetFrameLoop.bbox.height.toFixed(1)} mm)，提取内部 ${outerLoops.length} 个零件外轮廓。`
    )
  }
  if (ignoredSmallLoops.length > 0) {
    warnings.push(
      `已自动过滤 ${ignoredSmallLoops.length} 个小尺寸对位标记（最大边 < ${minOuterPartSize} mm）。`
    )
  }
  if (openPaths.length > 0) {
    warnings.push(
      `检测到 ${openPaths.length} 条非闭合开放曲线（可在动态工序中添加「沿线雕刻/开放曲线」进行无重复加工）。`
    )
  }
  appendUnsupportedWarning(warnings, stats)

  return {
    loops: activeLoops,
    outerLoops,
    holeLoops,
    openPaths,
    layers,
    sheetFrameLoop,
    ignoredSmallLoops,
    originalBBox,
    normalizedBBox,
    offsetApplied: { x: finalShiftX, y: finalShiftY },
    originMode,
    stats,
    warnings,
  }
}

function sortLoopsSpatially(loops: ContourLoop[], startBottomRight = false): ContourLoop[] {
  if (loops.length <= 1) return loops
  const remaining = [...loops]
  remaining.sort((a, b) => {
    if (Math.abs(a.bbox.minX - b.bbox.minX) > 20) {
      return startBottomRight ? b.bbox.minX - a.bbox.minX : a.bbox.minX - b.bbox.minX
    }
    return a.bbox.minY - b.bbox.minY
  })
  const ordered: ContourLoop[] = [remaining.shift()!]
  while (remaining.length > 0) {
    const prev = ordered[ordered.length - 1]
    const px = (prev.bbox.minX + prev.bbox.maxX) * 0.5
    const py = (prev.bbox.minY + prev.bbox.maxY) * 0.5
    let bestIdx = 0
    let bestDist = Infinity
    for (let i = 0; i < remaining.length; i++) {
      const c = remaining[i]
      const cx = (c.bbox.minX + c.bbox.maxX) * 0.5
      const cy = (c.bbox.minY + c.bbox.maxY) * 0.5
      const d = Math.hypot(cx - px, cy - py)
      if (d < bestDist) {
        bestDist = d
        bestIdx = i
      }
    }
    ordered.push(remaining.splice(bestIdx, 1)[0])
  }
  return ordered
}

function appendUnsupportedWarning(warnings: string[], stats: DxfEntityStats) {
  if (stats.unsupported <= 0) return
  const summary = Object.entries(stats.unsupportedTypes)
    .sort((a, b) => b[1] - a[1])
    .map(([type, count]) => `${type}×${count}`)
    .join(', ')
  warnings.push(`忽略了 ${stats.unsupported} 个非轮廓图元（${summary}）。`)
}

/**
 * Re-normalize an already parsed DXF result to a different origin mode without reparsing.
 */
export function renormalizeOrigin(dxfText: string, originMode: OriginMode): ParsedDxfResult {
  return parseDxfContent(dxfText, originMode)
}

function expandPolylineVertices(
  verts: DxfVertexLike[],
  closed: boolean,
  chordTolerance: number
): Point2D[] {
  const result: Point2D[] = []
  if (verts.length === 0) return result

  result.push({ x: verts[0].x, y: verts[0].y })
  const segCount = closed ? verts.length : verts.length - 1

  for (let i = 0; i < segCount; i++) {
    const v1 = verts[i]
    const v2 = verts[(i + 1) % verts.length]
    const p1: Point2D = { x: v1.x, y: v1.y }
    const p2: Point2D = { x: v2.x, y: v2.y }
    const bulge = v1.bulge ?? 0

    if (Math.abs(bulge) > 1e-6) {
      const arcPts = discretizeBulgeSegment(p1, p2, bulge, chordTolerance)
      result.push(...arcPts)
    } else {
      result.push(p2)
    }
  }
  return result
}

/**
 * Iteratively stitch head-to-tail connected open chains into closed polygons.
 * Uses tight tolerance first, then allows tiny CAD export rounding gap closure.
 * Any chains that remain open are discarded as auxiliary/dimension lines.
 */
function stitchOpenChainsIntoLoops(
  chains: RawOpenChain[],
  tolerance: number,
  closeFallbackTolerance: number
): {
  stitchedLoops: RawClosedPolygon[]
  remainingOpenChains: RawOpenChain[]
  unclosedEntityCount: number
} {
  const pool: RawOpenChain[] = chains.map((c) => ({
    points: [...c.points],
    entityCount: c.entityCount,
    layer: c.layer,
  }))
  const stitchedLoops: RawClosedPolygon[] = []
  const remainingOpenChains: RawOpenChain[] = []
  let unclosedEntityCount = 0

  while (pool.length > 0) {
    const current = pool.shift()!
    let extended = true

    while (extended) {
      extended = false

      const head = current.points[0]
      const tail = current.points[current.points.length - 1]
      if (current.points.length >= 3 && dist2D(head, tail) <= tolerance) {
        break
      }

      let bestIdx = -1
      let bestDist = tolerance
      let mode: 'tail-to-start' | 'tail-to-end' | 'head-to-end' | 'head-to-start' = 'tail-to-start'

      for (let i = 0; i < pool.length; i++) {
        const cand = pool[i]
        const cStart = cand.points[0]
        const cEnd = cand.points[cand.points.length - 1]

        const dTS = dist2D(tail, cStart)
        if (dTS <= bestDist) {
          bestDist = dTS
          bestIdx = i
          mode = 'tail-to-start'
        }
        const dTE = dist2D(tail, cEnd)
        if (dTE <= bestDist) {
          bestDist = dTE
          bestIdx = i
          mode = 'tail-to-end'
        }
        const dHE = dist2D(head, cEnd)
        if (dHE <= bestDist) {
          bestDist = dHE
          bestIdx = i
          mode = 'head-to-end'
        }
        const dHS = dist2D(head, cStart)
        if (dHS <= bestDist) {
          bestDist = dHS
          bestIdx = i
          mode = 'head-to-start'
        }
      }

      if (bestIdx >= 0) {
        const matched = pool.splice(bestIdx, 1)[0]
        current.entityCount += matched.entityCount

        if (mode === 'tail-to-start') {
          current.points.push(...matched.points.slice(1))
        } else if (mode === 'tail-to-end') {
          const rev = [...matched.points].reverse()
          current.points.push(...rev.slice(1))
        } else if (mode === 'head-to-end') {
          current.points = [...matched.points.slice(0, -1), ...current.points]
        } else {
          const rev = [...matched.points].reverse()
          current.points = [...rev.slice(0, -1), ...current.points]
        }
        extended = true
      }
    }

    const finalHead = current.points[0]
    const finalTail = current.points[current.points.length - 1]
    if (current.points.length >= 3 && dist2D(finalHead, finalTail) <= closeFallbackTolerance) {
      const cleaned = cleanPolygonPoints(current.points, true, 1e-4)
      if (cleaned.length >= 3) {
        stitchedLoops.push({ points: cleaned, layer: current.layer })
      } else {
        unclosedEntityCount += current.entityCount
      }
    } else {
      unclosedEntityCount += current.entityCount
      const cleanedOpen = cleanPolygonPoints(current.points, false, 1e-4)
      if (cleanedOpen.length >= 2) {
        remainingOpenChains.push({
          points: cleanedOpen,
          entityCount: current.entityCount,
          layer: current.layer,
        })
      }
    }
  }

  return { stitchedLoops, remainingOpenChains, unclosedEntityCount }
}

function computeOpenPolylineLength(pts: Point2D[]): number {
  let len = 0
  for (let i = 1; i < pts.length; i++) {
    len += dist2D(pts[i - 1], pts[i])
  }
  return len
}

function roundCoord(val: number): number {
  return Math.round(val * 10000) / 10000
}

import {
  Clipper,
  FillRule,
  Path64,
  Paths64,
  Point64,
} from 'clipper2-js'
import type {
  ArcMoveMeta,
  CamGenerationResult,
  CamOperationConfig,
  CamParams,
  ContourLoop,
  OpenPathItem,
  OperationToolpath,
  ParsedDxfResult,
  PathOptimizationStats,
  Point2D,
  PreviewPathSegment,
  TabMarker,
  ToolMove,
  ToolpathPass,
} from './types'
import {
  cleanPolygonPoints,
  closestPointOnClosedPolygon,
  computeBoundingBox,
  computePerimeter,
  computeSignedArea,
  DEFAULT_CHORD_TOLERANCE,
  discretizeArc,
  dist2D,
  ensureWinding,
  EPSILON,
  rotateClosedPolygonToClosestPoint,
  rotateClosedPolygonToLongestEdgeMidpoint,
  sampleClosedPolygonAtDistance,
} from './geometry'
import {
  chainOpenPathsNonRepeating,
  getLoopCentroid,
  optimizeItemsMinTime,
} from './pathOptimizer'
import {
  computeExactArcLength,
  filterAndFitToolMoves,
} from './pathFilter'

const CLIPPER_SCALE = 10000 // 0.0001 mm resolution
const RAPID_FEED_MM_MIN = 3000 // used for time estimation
const FANUC_RETRACT_FEED = 8000 // fast G1 retract feed rate matching Mastercam Fanuc post

interface TabInterval {
  marker: TabMarker
  startDist: number
  endDist: number
}

export interface LeadInOutGeometry {
  /** Discretized polyline points for preview & G01 mode */
  leadInPoints: Point2D[]
  leadOutPoints: Point2D[]
  /** Extra contour points walked past polygon[0] before lead-out when leadOverlap > 0 */
  overlapPoints?: Point2D[]
  /** True geometric arc data for Fanuc G02/G03 output */
  lineInStart?: Point2D
  arcInStart?: Point2D
  arcInMeta?: ArcMoveMeta
  arcOutEnd?: Point2D
  arcOutMeta?: ArcMoveMeta
  lineOutEnd?: Point2D
}

/**
 * Exact continuous single-polygon Clipper2 offsetter (Angus Johnson's ClipperOffset algorithm,
 * implemented directly to avoid clipper2-js@1.1.3's pass-by-value `prev` bug in ClipperOffset).
 * Guarantees zero hairline cracks, zero inward gouge spikes, and fast Clipper64 boolean cleanup.
 * Positive deltaMm offsets outward; negative deltaMm offsets inward.
 */
export function offsetPolygonWithClipper(
  points: Point2D[],
  deltaMm: number,
  arcToleranceMm = DEFAULT_CHORD_TOLERANCE
): Point2D[][] {
  if (points.length < 3) return []
  const cleanedInput = cleanPolygonPoints(points, true, 1e-4)
  if (cleanedInput.length < 3) return []

  if (Math.abs(deltaMm) < 1e-6) {
    return [cleanedInput]
  }

  const radius = Math.abs(deltaMm)
  const ccwInput = ensureWinding(cleanedInput, true)

  const toPath64 = (pts: Point2D[]): Path64 => {
    const p = new Path64()
    for (const pt of pts) {
      p.push(new Point64(Math.round(pt.x * CLIPPER_SCALE), Math.round(pt.y * CLIPPER_SCALE)))
    }
    return p
  }

  // Normalize subject polygon (CCW / positive area) and remove redundant micro-jitter vertices
  let subjectPath = toPath64(ccwInput)
  if (!Clipper.isPositive(subjectPath)) {
    subjectPath = Clipper.reversePath(subjectPath)
  }
  const simplifiedSubject = Clipper.simplifyPath(subjectPath, 0.008 * CLIPPER_SCALE, true)
  if (simplifiedSubject.length >= 3) {
    subjectPath = Clipper.isPositive(simplifiedSubject)
      ? simplifiedSubject
      : Clipper.reversePath(simplifiedSubject)
  }
  const subjectPaths = new Paths64()
  subjectPaths.push(subjectPath)

  const workPts: Point2D[] = subjectPath.map((p) => ({
    x: p.x / CLIPPER_SCALE,
    y: p.y / CLIPPER_SCALE,
  }))
  const n = workPts.length
  if (n < 3) return []

  // Compute unit offset normal for each edge i -> (i + 1) % n
  const sign = deltaMm > 0 ? 1 : -1
  const edgeNormals: Point2D[] = new Array(n)
  for (let i = 0; i < n; i++) {
    const a = workPts[i]
    const b = workPts[(i + 1) % n]
    const dx = b.x - a.x
    const dy = b.y - a.y
    const len = Math.hypot(dx, dy)
    if (len > EPSILON) {
      edgeNormals[i] = { x: (sign * dy) / len, y: (-sign * dx) / len }
    } else {
      edgeNormals[i] = { x: 0, y: 0 }
    }
  }

  const rawOffsetPts: Point2D[] = []
  const cornerArcTol = Math.min(arcToleranceMm * 0.5, 0.025)

  for (let i = 0; i < n; i++) {
    const v = workPts[i]
    const nPrev = edgeNormals[(i - 1 + n) % n]
    const nCurr = edgeNormals[i]
    if ((nPrev.x === 0 && nPrev.y === 0) || (nCurr.x === 0 && nCurr.y === 0)) {
      continue
    }

    const pIn: Point2D = { x: v.x + nPrev.x * radius, y: v.y + nPrev.y * radius }
    const pOut: Point2D = { x: v.x + nCurr.x * radius, y: v.y + nCurr.y * radius }

    const sinA = nPrev.x * nCurr.y - nPrev.y * nCurr.x
    const cosA = nPrev.x * nCurr.x + nPrev.y * nCurr.y

    if (deltaMm > 0) {
      if (sinA > 1e-5 || cosA < -0.999) {
        const startAng = Math.atan2(nPrev.y, nPrev.x)
        const endAng = Math.atan2(nCurr.y, nCurr.x)
        const arcPts = discretizeArc(v.x, v.y, radius, startAng, endAng, true, cornerArcTol, true)
        if (arcPts.length > 0) {
          arcPts[0] = pIn
          arcPts[arcPts.length - 1] = pOut
          rawOffsetPts.push(...arcPts)
        } else {
          rawOffsetPts.push(pIn, pOut)
        }
      } else if (sinA < -1e-5) {
        rawOffsetPts.push(pIn, v, pOut)
      } else {
        rawOffsetPts.push(pOut)
      }
    } else {
      if (sinA < -1e-5 || cosA < -0.999) {
        const startAng = Math.atan2(nPrev.y, nPrev.x)
        const endAng = Math.atan2(nCurr.y, nCurr.x)
        const arcPts = discretizeArc(v.x, v.y, radius, startAng, endAng, false, cornerArcTol, true)
        if (arcPts.length > 0) {
          arcPts[0] = pIn
          arcPts[arcPts.length - 1] = pOut
          rawOffsetPts.push(...arcPts)
        } else {
          rawOffsetPts.push(pIn, pOut)
        }
      } else if (sinA > 1e-5) {
        rawOffsetPts.push(pIn, v, pOut)
      } else {
        rawOffsetPts.push(pOut)
      }
    }
  }

  if (rawOffsetPts.length < 3) return []

  const rawPaths = new Paths64()
  rawPaths.push(toPath64(rawOffsetPts))

  let solution: Paths64
  if (deltaMm > 0) {
    const cleanedRaw = Clipper.Union(rawPaths, undefined, FillRule.Positive)
    solution = Clipper.Union(subjectPaths, cleanedRaw, FillRule.NonZero)
  } else {
    const positiveOnly = Clipper.Union(rawPaths, undefined, FillRule.Positive)
    if (positiveOnly.length === 0) return []
    solution = Clipper.Intersect(positiveOnly, subjectPaths, FillRule.NonZero)
  }

  const results: Point2D[][] = []
  for (const solPath of solution) {
    if (!Clipper.isPositive(solPath)) continue
    const simplified = Clipper.simplifyPath(solPath, 0.008 * CLIPPER_SCALE, true)
    const finalPath = simplified.length >= 3 ? simplified : solPath
    const pts: Point2D[] = finalPath.map((p) => ({
      x: round4(p.x / CLIPPER_SCALE),
      y: round4(p.y / CLIPPER_SCALE),
    }))
    const cleaned = cleanPolygonPoints(pts, true, 1e-4)
    if (cleaned.length >= 3 && Math.abs(computeSignedArea(cleaned)) > 1e-3) {
      results.push(cleaned)
    }
  }
  return results
}

/**
 * Compute material top Z and final cutting bottom Z based on zZeroMode ('top' or 'bottom').
 */
export function computeMaterialZBounds(params: CamParams): { topZ: number; finalZ: number } {
  if (params.material.zZeroMode === 'bottom') {
    return {
      topZ: round4(params.material.thickness),
      finalZ: round4(-Math.max(0, params.material.throughCutAllowance)),
    }
  }
  return {
    topZ: 0,
    finalZ: round4(-(params.material.thickness + params.material.throughCutAllowance)),
  }
}

/**
 * Compute target bottom Z for an operation, honoring optional cutDepthOverride (e.g. 0.3mm engraving).
 */
function computeOperationTargetZ(
  op: CamOperationConfig,
  topZ: number,
  defaultFinalZ: number
): number {
  if (op.cutDepthOverride !== null && op.cutDepthOverride > 0) {
    return round4(topZ - op.cutDepthOverride)
  }
  return defaultFinalZ
}

/**
 * Compute Z step-down levels from topZ down to finalZ.
 */
export function computeZLevels(
  finalZ: number,
  stepDown: number,
  singlePass = false,
  topZ = 0
): number[] {
  const targetZ = round4(finalZ)
  if (singlePass || stepDown <= 0) {
    return [targetZ]
  }

  const totalDepth = topZ - targetZ
  if (totalDepth <= stepDown + 1e-4) {
    return [targetZ]
  }

  const levels: number[] = []
  let currentZ = topZ - stepDown
  while (currentZ > targetZ + 1e-4) {
    levels.push(round4(currentZ))
    currentZ -= stepDown
  }
  levels.push(targetZ)
  return levels
}

// ============================================================================
// Geometry Auto-Matching Rules (One-Click Mastercam Automation)
// ============================================================================

function matchesLayerFilter(layer: string, filterStr: string): boolean {
  const trimmed = filterStr.trim()
  if (!trimmed) return true
  const keywords = trimmed
    .split(/[,，;；\s]+/)
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean)
  if (keywords.length === 0) return true
  const target = (layer || '0').toLowerCase()
  return keywords.some((kw) => target === kw || target.includes(kw))
}

function selectLoopsForOperation(
  dxf: ParsedDxfResult,
  op: CamOperationConfig
): ContourLoop[] {
  const sel = op.selector
  const effectiveSource =
    sel.source === 'auto'
      ? op.kind === 'outer-rough' || op.kind === 'outer-finish'
        ? 'outer'
        : op.kind === 'point-drill' || op.kind === 'hole-mill' || op.kind === 'inner-contour'
          ? 'holes'
          : 'outer'
      : sel.source

  let pool: ContourLoop[] = []
  if (effectiveSource === 'outer') pool = dxf.outerLoops
  else if (effectiveSource === 'holes') pool = dxf.holeLoops
  else if (effectiveSource === 'all-closed') pool = dxf.loops
  else pool = []

  const shapeFilter = sel.shapeFilter ?? 'all'
  return pool.filter((loop) => {
    if (shapeFilter !== 'all' && (loop.shape ?? 'other') !== shapeFilter) return false
    if (!matchesLayerFilter(loop.layer, sel.layerFilter)) return false
    const size = loop.obbLong ?? Math.max(loop.bbox.width, loop.bbox.height)
    if (sel.minSize > 0 && size < sel.minSize - 1e-4) return false
    if (sel.maxSize > 0 && size > sel.maxSize + 1e-4) return false
    return true
  })
}

function selectOpenPathsForOperation(
  dxf: ParsedDxfResult,
  op: CamOperationConfig
): OpenPathItem[] {
  const sel = op.selector
  if (sel.source !== 'auto' && sel.source !== 'open') {
    return []
  }
  return dxf.openPaths.filter((item) => {
    if (!matchesLayerFilter(item.layer, sel.layerFilter)) return false
    if (sel.minSize > 0 && item.length < sel.minSize - 1e-4) return false
    if (sel.maxSize > 0 && item.length > sel.maxSize + 1e-4) return false
    return true
  })
}

// ============================================================================
// Main Dynamic Multi-Operation Toolpath Engine
// ============================================================================

interface OptAccumulator {
  unoptimizedRapidMm: number
  optimizedRapidMm: number
  openChainCount: number
  mergedOpenSegments: number
  dedupedOpenSegments: number
  arcsFitted: number
  linesReduced: number
}

/**
 * Generate toolpaths for every operation in the user's dynamic operation stack (`params.operations`),
 * applying shortest-time TSP ordering & non-repeating open-curve chaining when enabled.
 */
export function generateCamToolpaths(
  dxf: ParsedDxfResult,
  params: CamParams
): CamGenerationResult {
  const { topZ, finalZ } = computeMaterialZBounds(params)
  const safeZ = params.material.safeHeight

  const opConfigs: CamOperationConfig[] =
    params.operations && params.operations.length > 0 ? params.operations : []

  const optAcc: OptAccumulator = {
    unoptimizedRapidMm: 0,
    optimizedRapidMm: 0,
    openChainCount: 0,
    mergedOpenSegments: 0,
    dedupedOpenSegments: 0,
    arcsFitted: 0,
    linesReduced: 0,
  }

  const operations: OperationToolpath[] = []

  for (const opCfg of opConfigs) {
    let result: OperationToolpath
    switch (opCfg.kind) {
      case 'point-drill':
        result = generatePointDrillOperation(dxf, opCfg, topZ, finalZ, safeZ, params, optAcc)
        break
      case 'hole-mill':
      case 'inner-contour':
        result = generateInnerLoopOperation(dxf, opCfg, topZ, finalZ, safeZ, params, optAcc)
        break
      case 'outer-rough':
      case 'outer-finish':
        result = generateOuterLoopOperation(dxf, opCfg, topZ, finalZ, safeZ, params, optAcc)
        break
      case 'open-engrave':
        result = generateOpenEngraveOperation(dxf, opCfg, topZ, finalZ, safeZ, params, optAcc)
        break
    }
    operations.push(result)
  }

  // Pick visual tabs (prefer finish ops, else any outer op with tabs)
  const finishWithTabs = operations.find((o) => o.kind === 'outer-finish' && o.tabs.length > 0)
  const anyWithTabs = operations.find((o) => o.tabs.length > 0)
  const visualTabs = finishWithTabs?.tabs ?? anyWithTabs?.tabs ?? []

  // Legacy 3-slot shortcuts for backward compatibility
  const emptyOp = (id: string, kind: CamOperationConfig['kind'], name: string, toolNo: number): OperationToolpath => ({
    id,
    kind,
    name,
    color: '#64748b',
    toolNumber: toolNo,
    toolDiameter: 3.0,
    spindleSpeed: 18000,
    feedRate: 1500,
    plungeRate: 400,
    finishAllowance: 0,
    pauseBefore: false,
    coolant: false,
    matchedCount: 0,
    passes: [],
    previewSegments: [],
    tabs: [],
    warnings: [],
    estimatedLengthMm: 0,
    estimatedRapidMm: 0,
    estimatedTimeSec: 0,
  })

  const hole =
    operations.find((o) => o.id === 'hole' || o.kind === 'hole-mill' || o.kind === 'point-drill') ??
    emptyOp('hole', 'hole-mill', '开孔', 1)
  const rough =
    operations.find((o) => o.id === 'rough' || o.kind === 'outer-rough') ??
    emptyOp('rough', 'outer-rough', '切边粗切', 2)
  const finish =
    operations.find((o) => o.id === 'finish' || o.kind === 'outer-finish') ??
    emptyOp('finish', 'outer-finish', '精修光边', 3)

  const warnings: string[] = []
  let totalLengthMm = 0
  let totalRapidMm = 0
  let totalTimeSec = 0
  for (const op of operations) {
    warnings.push(...op.warnings)
    totalLengthMm += op.estimatedLengthMm
    totalRapidMm += op.estimatedRapidMm
    totalTimeSec += op.estimatedTimeSec
  }

  const rapidSavedMm = Math.max(0, round4(optAcc.unoptimizedRapidMm - optAcc.optimizedRapidMm))
  const timeSavedSec = Math.round((rapidSavedMm / RAPID_FEED_MM_MIN) * 60 * 10) / 10

  const optimizationStats: PathOptimizationStats = {
    mode: params.pathOptimization ?? 'min-time',
    unoptimizedRapidMm: round4(optAcc.unoptimizedRapidMm),
    optimizedRapidMm: round4(optAcc.optimizedRapidMm),
    rapidSavedMm,
    timeSavedSec,
    openChainCount: optAcc.openChainCount,
    mergedOpenSegments: optAcc.mergedOpenSegments,
    dedupedOpenSegments: optAcc.dedupedOpenSegments,
    arcsFitted: optAcc.arcsFitted,
    linesReduced: optAcc.linesReduced,
  }

  return {
    finalDepth: finalZ,
    operations,
    hole,
    rough,
    finish,
    visualTabs,
    optimizationStats,
    warnings,
    totalLengthMm: round4(totalLengthMm),
    totalRapidMm: round4(totalRapidMm),
    totalTimeSec: Math.round(totalTimeSec),
  }
}

// ============================================================================
// 1. Point Drilling / Center Pecking Operation
// ============================================================================

function generatePointDrillOperation(
  dxf: ParsedDxfResult,
  op: CamOperationConfig,
  topZ: number,
  defaultFinalZ: number,
  safeZ: number,
  params: CamParams,
  optAcc: OptAccumulator
): OperationToolpath {
  const passes: ToolpathPass[] = []
  const previewSegments: PreviewPathSegment[] = []
  const warnings: string[] = []

  const matched = op.enabled ? selectLoopsForOperation(dxf, op) : []

  if (op.enabled && matched.length > 0) {
    const targetZ = computeOperationTargetZ(op, topZ, defaultFinalZ)
    const zLevels = computeZLevels(targetZ, op.stepDown, false, topZ)
    const drillItems = matched.map((loop) => ({
      loop,
      center: {
        x: round4((loop.bbox.minX + loop.bbox.maxX) * 0.5),
        y: round4((loop.bbox.minY + loop.bbox.maxY) * 0.5),
      },
    }))

    const orderedItems =
      params.pathOptimization === 'min-time'
        ? (() => {
            const opt = optimizeItemsMinTime(drillItems, (it) => it.center)
            optAcc.unoptimizedRapidMm += opt.unoptimizedRapidMm
            optAcc.optimizedRapidMm += opt.optimizedRapidMm
            return opt.ordered
          })()
        : drillItems

    const useTrueArcs = params.postDialect === 'fanuc-mcam'
    let prevCenter: Point2D | null = null

    for (const item of orderedItems) {
      const { x: cx, y: cy } = item.center
      if (prevCenter) {
        previewSegments.push({
          points: [prevCenter, item.center],
          closed: false,
          isRapid: true,
        })
      }
      prevCenter = item.center

      // Crosshair + small circle preview marker at drill center
      const rMark = Math.max(0.4, op.toolDiameter * 0.5)
      previewSegments.push({
        points: [
          { x: cx - rMark, y: cy },
          { x: cx + rMark, y: cy },
        ],
        closed: false,
        isDrillPoint: true,
      })
      previewSegments.push({
        points: [
          { x: cx, y: cy - rMark },
          { x: cx, y: cy + rMark },
        ],
        closed: false,
        isDrillPoint: true,
      })

      // Single pass with peck retracts down to targetZ
      const moves: ToolMove[] = [{ kind: 'rapid', x: cx, y: cy, z: safeZ }]
      if (
        useTrueArcs &&
        params.material.approachHeight > targetZ + 0.5 &&
        params.material.approachHeight < safeZ - 0.1
      ) {
        moves.push({ kind: 'rapid', x: cx, y: cy, z: params.material.approachHeight })
      }
      for (let zi = 0; zi < zLevels.length; zi++) {
        moves.push({ kind: 'plunge', x: cx, y: cy, z: zLevels[zi], feed: op.plungeRate })
        if (zi < zLevels.length - 1) {
          moves.push({ kind: 'rapid', x: cx, y: cy, z: Math.min(safeZ, topZ + 1.5) })
        }
      }
      const drillRetractZ = useTrueArcs
        ? computeFastRetractZ(targetZ, params.material.retractHeight, safeZ)
        : null
      if (drillRetractZ !== null) {
        moves.push({
          kind: 'retract-feed',
          x: cx,
          y: cy,
          z: drillRetractZ,
          feed: FANUC_RETRACT_FEED,
        })
      }
      moves.push({ kind: 'rapid', x: cx, y: cy, z: safeZ })

      passes.push({
        loopId: item.loop.id,
        zDepth: targetZ,
        isBottomPass: true,
        hasTabs: false,
        moves,
      })
    }
  }

  return finalizeOperationToolpath(op, matched.length, passes, previewSegments, [], warnings)
}

// ============================================================================
// 2. Hole Milling / Inner Contour Operation
// ============================================================================

function generateInnerLoopOperation(
  dxf: ParsedDxfResult,
  op: CamOperationConfig,
  topZ: number,
  defaultFinalZ: number,
  safeZ: number,
  params: CamParams,
  optAcc: OptAccumulator
): OperationToolpath {
  const passes: ToolpathPass[] = []
  const previewSegments: PreviewPathSegment[] = []
  const warnings: string[] = []

  const matched = op.enabled ? selectLoopsForOperation(dxf, op) : []

  if (op.enabled && matched.length > 0) {
    const isChamfer = op.millingType === 'chamfer'
    const isRamp = op.millingType === 'ramp'
    const rampMethod = op.rampMethod ?? 'angle'
    const chamferW = Math.max(0, Number(op.chamferWidth) || 0.5)
    const chamferBottom = Math.max(0, Number(op.chamferBottomOffset) || 0.5)
    const targetZ = isChamfer
      ? round4(topZ - (chamferW + chamferBottom))
      : computeOperationTargetZ(op, topZ, defaultFinalZ)
    const effectiveStepDown =
      isRamp && rampMethod === 'plunge'
        ? Math.max(0.05, Number(op.rampDepth) || op.stepDown)
        : op.stepDown
    const zLevels = computeOperationZLevels(op, targetZ, topZ, isChamfer, effectiveStepDown)
    const compType = op.compensationType ?? 'computer'
    const compDir = op.compensationDirection
    // Inside a hole, Mastercam left compensation (climb milling) travels CCW; right travels CW.
    const holeCcw =
      op.cutDirection !== 'inherit' ? op.cutDirection === 'ccw' : compDir !== 'right'
    const zeroOffset = compType === 'off' || compType === 'control' || compDir === 'off'
    const baseOffset = zeroOffset
      ? 0
      : isChamfer
        ? Math.min(op.toolDiameter / 2, chamferBottom)
        : op.toolDiameter / 2 + Math.max(0, op.finishAllowance)
    const useFanucArc = params.postDialect === 'fanuc-mcam'
    const ringSpecs = computeRadialRingSpecs(op, false)

    const orderedLoops =
      params.pathOptimization === 'min-time'
        ? (() => {
            const opt = optimizeItemsMinTime(matched, getLoopCentroid)
            optAcc.unoptimizedRapidMm += opt.unoptimizedRapidMm
            optAcc.optimizedRapidMm += opt.optimizedRapidMm
            return opt.ordered
          })()
        : matched

    let prevExit: Point2D | null = null

    for (const loop of orderedLoops) {
      const baseOffsetPolys = offsetPolygonWithClipper(loop.points, -baseOffset)

      if (baseOffsetPolys.length === 0) {
        const minDim = Math.min(loop.bbox.width, loop.bbox.height)
        if (minDim >= op.toolDiameter * 0.92 && minDim <= op.toolDiameter * 1.08) {
          const cx = round4((loop.bbox.minX + loop.bbox.maxX) / 2)
          const cy = round4((loop.bbox.minY + loop.bbox.maxY) / 2)
          warnings.push(
            `[${op.name}] 内孔 ${loop.id} 直径 (${minDim.toFixed(2)}mm) 与刀径 (${op.toolDiameter}mm) 接近，已自动采用中心啄钻。`
          )
          if (prevExit) {
            previewSegments.push({ points: [prevExit, { x: cx, y: cy }], closed: false, isRapid: true })
          }
          prevExit = { x: cx, y: cy }
          previewSegments.push({
            points: [
              { x: cx - 0.35, y: cy },
              { x: cx + 0.35, y: cy },
            ],
            closed: false,
            isDrillPoint: true,
          })
          previewSegments.push({
            points: [
              { x: cx, y: cy - 0.35 },
              { x: cx, y: cy + 0.35 },
            ],
            closed: false,
            isDrillPoint: true,
          })
          for (let zi = 0; zi < zLevels.length; zi++) {
            const z = zLevels[zi]
            passes.push({
              loopId: loop.id,
              zDepth: z,
              isBottomPass: zi === zLevels.length - 1,
              hasTabs: false,
              moves: [
                { kind: 'rapid', x: cx, y: cy, z: safeZ },
                { kind: 'plunge', x: cx, y: cy, z, feed: op.plungeRate },
                { kind: 'rapid', x: cx, y: cy, z: safeZ },
              ],
            })
          }
        } else {
          warnings.push(
            `[${op.name}] 内孔 ${loop.id} 尺寸 (${minDim.toFixed(2)}mm) 小于刀具直径 (${op.toolDiameter}mm)，无法向内偏置，已跳过。`
          )
        }
        continue
      }

      // Build radial rings stepping from inside the hole outward to final wall (matching Mastercam Multi Passes)
      const radialRings: {
        poly: Point2D[]
        leads: LeadInOutGeometry
        tabIntervals: TabInterval[]
        isFinishRing: boolean
        passOrderIdx: number
      }[] = []
      let firstRingAnchor: Point2D | null = null

      const effLineLen =
        op.leadLineLength !== undefined
          ? Math.max(0, Number(op.leadLineLength) || 0)
          : useFanucArc
            ? Math.max(0, Number(op.leadRadius) || 0)
            : 0
      const effArcR = Math.max(0, Number(op.leadRadius) || 0)
      const effArcSweep = op.leadArcSweep !== undefined ? Number(op.leadArcSweep) : 90
      const effOverlap = Math.max(0, Number(op.leadOverlap) || 0)

      for (let specIdx = 0; specIdx < ringSpecs.length; specIdx++) {
        const spec = ringSpecs[specIdx]
        const ringPolys =
          spec.extraOffset <= 1e-6
            ? baseOffsetPolys
            : offsetPolygonWithClipper(loop.points, -(baseOffset + spec.extraOffset))
        if (ringPolys.length === 0) continue

        for (const poly of ringPolys) {
          const ringCcw = spec.reverseDir ? !holeCcw : holeCcw
          let ordered = ensureWinding(poly, ringCcw)
          if (firstRingAnchor) {
            ordered = rotateClosedPolygonToClosestPoint(ordered, firstRingAnchor)
          } else if (params.pathOptimization === 'min-time' && prevExit) {
            ordered = rotateClosedPolygonToClosestPoint(ordered, prevExit)
          }
          if (!firstRingAnchor && ordered.length > 0) {
            firstRingAnchor = ordered[0]
          }

          // Only apply inward lead-in/out when hole has enough clearance to avoid opposite wall collision
          const polyBox = computeBoundingBox(ordered)
          const minInnerDim = Math.min(polyBox.width, polyBox.height)
          const leadClearance = (effArcR + effLineLen) * 2.2
          const allowInwardLead =
            (effArcR > 0.05 || effLineLen > 0.05) && minInnerDim > leadClearance
          const leads =
            allowInwardLead || effOverlap > 0.005
              ? buildTangentArcLeadInOut(
                  ordered,
                  allowInwardLead ? effArcR : 0,
                  DEFAULT_CHORD_TOLERANCE,
                  allowInwardLead && effLineLen > 0.05,
                  allowInwardLead ? effLineLen : 0,
                  true,
                  effArcSweep,
                  effOverlap
                )
              : { leadInPoints: [], leadOutPoints: [] }

          previewSegments.push({ points: ordered, closed: true })
          if (leads.leadInPoints.length >= 2) {
            previewSegments.push({ points: leads.leadInPoints, closed: false, isLead: true })
          }
          if (leads.leadOutPoints.length >= 2) {
            previewSegments.push({ points: leads.leadOutPoints, closed: false, isLead: true })
          }

          radialRings.push({
            poly: ordered,
            leads,
            tabIntervals: [],
            isFinishRing: spec.isFinishRing,
            passOrderIdx: specIdx,
          })
        }
      }

      if (radialRings.length === 0) continue

      const firstEntry =
        radialRings[0].leads.lineInStart ??
        radialRings[0].leads.leadInPoints[0] ??
        radialRings[0].poly[0]
      const lastRing = radialRings[radialRings.length - 1]
      const lastExit =
        lastRing.leads.lineOutEnd ??
        lastRing.leads.leadOutPoints[lastRing.leads.leadOutPoints.length - 1] ??
        lastRing.leads.overlapPoints?.[lastRing.leads.overlapPoints.length - 1] ??
        lastRing.poly[0]

      if (prevExit && firstEntry) {
        previewSegments.push({ points: [prevExit, firstEntry], closed: false, isRapid: true })
      }
      prevExit = lastExit ?? firstEntry ?? prevExit

      const filterTol = Math.max(0, params.pathFilterTolerance ?? 0)
      if (isRamp && (rampMethod === 'angle' || rampMethod === 'depth')) {
        for (const ring of radialRings) {
          let moves = buildRampContourMoves(
            ring.poly,
            topZ,
            targetZ,
            safeZ,
            op.feedRate,
            op.plungeRate,
            rampMethod,
            Math.max(0.1, Number(op.rampAngle) || 3),
            Math.max(0.05, Number(op.rampDepth) || 1),
            params
          )
          if (filterTol > 0) {
            const filtered = filterAndFitToolMoves(moves, filterTol, Boolean(params.arcFitting))
            moves = filtered.moves
            optAcc.arcsFitted += filtered.arcsFitted
            optAcc.linesReduced += filtered.segmentsSaved
          }
          passes.push({
            loopId: loop.id,
            zDepth: targetZ,
            isBottomPass: true,
            hasTabs: false,
            moves,
          })
        }
      } else {
        const keepDownRadial =
          op.multiPassesEnabled === true ? op.multiKeepToolDown === true : true
        const splitRingsByPass =
          op.multiPassesEnabled === true &&
          (op.multiPassOrder === 'by-pass' || !keepDownRadial)
        const hasLeadsOrMulti =
          radialRings.length > 1 ||
          radialRings.some(
            (r) =>
              r.leads.leadInPoints.length >= 2 ||
              r.leads.leadOutPoints.length >= 2 ||
              (r.leads.overlapPoints && r.leads.overlapPoints.length > 0)
          )

        for (let zi = 0; zi < zLevels.length; zi++) {
          const z = zLevels[zi]
          const isBottomPass = zi === zLevels.length - 1
          const activeRings = filterRadialRingsForZPass(radialRings, op, zi, isBottomPass)

          if (activeRings.length === 0) continue

          if (!hasLeadsOrMulti && activeRings.length === 1) {
            let moves = buildSimpleClosedPassMoves(
              activeRings[0].poly,
              z,
              safeZ,
              op.feedRate,
              op.plungeRate,
              params
            )
            if (filterTol > 0) {
              const filtered = filterAndFitToolMoves(moves, filterTol, Boolean(params.arcFitting))
              moves = filtered.moves
              optAcc.arcsFitted += filtered.arcsFitted
              optAcc.linesReduced += filtered.segmentsSaved
            }
            passes.push({
              loopId: loop.id,
              zDepth: z,
              isBottomPass,
              hasTabs: false,
              moves,
            })
          } else if (splitRingsByPass) {
            for (const ring of activeRings) {
              let moves = buildMultiRadialPassMoves(
                [ring],
                z,
                z,
                safeZ,
                op.feedRate,
                op.plungeRate,
                false,
                params
              )
              if (filterTol > 0) {
                const filtered = filterAndFitToolMoves(moves, filterTol, Boolean(params.arcFitting))
                moves = filtered.moves
                optAcc.arcsFitted += filtered.arcsFitted
                optAcc.linesReduced += filtered.segmentsSaved
              }
              passes.push({
                loopId: `${loop.id}__mp${ring.passOrderIdx}`,
                zDepth: z,
                isBottomPass,
                hasTabs: false,
                moves,
              })
            }
          } else {
            let moves = buildMultiRadialPassMoves(
              activeRings,
              z,
              z,
              safeZ,
              op.feedRate,
              op.plungeRate,
              false,
              params
            )
            if (filterTol > 0) {
              const filtered = filterAndFitToolMoves(moves, filterTol, Boolean(params.arcFitting))
              moves = filtered.moves
              optAcc.arcsFitted += filtered.arcsFitted
              optAcc.linesReduced += filtered.segmentsSaved
            }
            passes.push({
              loopId: loop.id,
              zDepth: z,
              isBottomPass,
              hasTabs: false,
              moves,
            })
          }
        }
      }
    }
  }

  const multiOrderedPasses =
    op.multiPassesEnabled === true && op.multiPassOrder === 'by-pass'
      ? [...passes].sort((a, b) => {
          const ma = Number(a.loopId.split('__mp')[1] ?? 0)
          const mb = Number(b.loopId.split('__mp')[1] ?? 0)
          return ma - mb
        })
      : passes
  const orderedPasses = applyDepthCutOrderAndKeepDown(multiOrderedPasses, op)
  return finalizeOperationToolpath(op, matched.length, orderedPasses, previewSegments, [], warnings)
}

// ============================================================================
// 3. Outer Contour Operation (Roughing / Finishing / Diamond Polishing)
// ============================================================================

function generateOuterLoopOperation(
  dxf: ParsedDxfResult,
  op: CamOperationConfig,
  topZ: number,
  defaultFinalZ: number,
  safeZ: number,
  params: CamParams,
  optAcc: OptAccumulator
): OperationToolpath {
  const passes: ToolpathPass[] = []
  const previewSegments: PreviewPathSegment[] = []
  const tabs: TabMarker[] = []
  const warnings: string[] = []

  const matched = op.enabled ? selectLoopsForOperation(dxf, op) : []

  if (op.enabled && matched.length > 0) {
    const isChamfer = op.millingType === 'chamfer'
    const isRamp = op.millingType === 'ramp'
    const rampMethod = op.rampMethod ?? 'angle'
    const chamferW = Math.max(0, Number(op.chamferWidth) || 0.5)
    const chamferBottom = Math.max(0, Number(op.chamferBottomOffset) || 0.5)
    const targetZ = isChamfer
      ? round4(topZ - (chamferW + chamferBottom))
      : computeOperationTargetZ(op, topZ, defaultFinalZ)
    const isFinish = op.kind === 'outer-finish'
    const effectiveStepDown =
      isRamp && rampMethod === 'plunge'
        ? Math.max(0.05, Number(op.rampDepth) || op.stepDown)
        : op.stepDown
    const zLevels = computeOperationZLevels(op, targetZ, topZ, isFinish || isChamfer, effectiveStepDown)
    const tabTopZ = computeTabTopZ(params, targetZ)
    const compType = op.compensationType ?? 'computer'
    const compDir = op.compensationDirection
    const zeroOffset = compType === 'off' || compType === 'control' || compDir === 'off'
    const baseOffset = zeroOffset
      ? 0
      : isChamfer
        ? Math.min(op.toolDiameter / 2, chamferBottom)
        : op.toolDiameter / 2 + Math.max(0, isFinish ? 0 : op.finishAllowance)
    const effectiveDir =
      op.cutDirection !== 'inherit'
        ? op.cutDirection
        : compDir === 'right'
          ? params.cutDirection === 'cw'
            ? 'ccw'
            : 'cw'
          : params.cutDirection
    const outerCcw = effectiveDir === 'ccw'
    const useFanucArc = params.postDialect === 'fanuc-mcam'
    const useMinTime = params.pathOptimization === 'min-time'
    const ringSpecs = computeRadialRingSpecs(op, isFinish)

    const orderedLoops = useMinTime
      ? (() => {
          const opt = optimizeItemsMinTime(matched, getLoopCentroid)
          optAcc.unoptimizedRapidMm += opt.unoptimizedRapidMm
          optAcc.optimizedRapidMm += opt.optimizedRapidMm
          return opt.ordered
        })()
      : matched

    let prevExitPt: Point2D | null = null

    for (const loop of orderedLoops) {
      const radialRings: {
        poly: Point2D[]
        leads: LeadInOutGeometry
        tabIntervals: TabInterval[]
        isFinishRing: boolean
        passOrderIdx: number
      }[] = []
      let firstRingAnchor: Point2D | null = null

      for (let specIdx = 0; specIdx < ringSpecs.length; specIdx++) {
        const spec = ringSpecs[specIdx]
        const offsetDist = baseOffset + spec.extraOffset
        const offsetPolys = offsetPolygonWithClipper(loop.points, offsetDist)
        if (offsetPolys.length === 0) {
          if (specIdx === ringSpecs.length - 1) {
            warnings.push(`[${op.name}] 外轮廓 ${loop.id} 偏置失败，已跳过。`)
          }
          continue
        }

        const primaryPoly = offsetPolys.reduce((best, cur) =>
          Math.abs(computeSignedArea(cur)) > Math.abs(computeSignedArea(best)) ? cur : best
        )
        const ringCcw = spec.reverseDir ? !outerCcw : outerCcw
        const ordered = ensureWinding(primaryPoly, ringCcw)

        let rotated: Point2D[]
        if (firstRingAnchor) {
          rotated = rotateClosedPolygonToClosestPoint(ordered, firstRingAnchor)
        } else if (useMinTime && prevExitPt) {
          rotated = rotateClosedPolygonToClosestPoint(ordered, prevExitPt)
        } else if (useFanucArc) {
          rotated = rotateClosedPolygonToUpperRightShoulder(ordered)
        } else {
          rotated = rotateClosedPolygonToLongestEdgeMidpoint(ordered)
        }

        if (!firstRingAnchor && rotated.length > 0) {
          firstRingAnchor = rotated[0]
        }

        const effLineLen =
          op.leadLineLength !== undefined
            ? Math.max(0, Number(op.leadLineLength) || 0)
            : useFanucArc
              ? Math.max(0, Number(op.leadRadius) || 0)
              : 0
        const effArcR = Math.max(0, Number(op.leadRadius) || 0)
        const effArcSweep = op.leadArcSweep !== undefined ? Number(op.leadArcSweep) : 90
        const effOverlap = Math.max(0, Number(op.leadOverlap) || 0)
        const leads =
          effArcR > 0.05 || effLineLen > 0.05 || effOverlap > 0.005
            ? buildTangentArcLeadInOut(
                rotated,
                effArcR,
                DEFAULT_CHORD_TOLERANCE,
                effLineLen > 0.05,
                effLineLen,
                false,
                effArcSweep,
                effOverlap
              )
            : { leadInPoints: [], leadOutPoints: [] }

        previewSegments.push({ points: rotated, closed: true })
        if (leads.leadInPoints.length >= 2) {
          previewSegments.push({ points: leads.leadInPoints, closed: false, isLead: true })
        }
        if (leads.leadOutPoints.length >= 2) {
          previewSegments.push({ points: leads.leadOutPoints, closed: false, isLead: true })
        }

        const tabIntervals =
          op.useTabs && params.tabs.enabled
            ? buildTabIntervals(rotated, loop, op.id, op.toolDiameter, params)
            : []
        if (specIdx === ringSpecs.length - 1) {
          tabs.push(...tabIntervals.map((t) => t.marker))
        }

        radialRings.push({
          poly: rotated,
          leads,
          tabIntervals,
          isFinishRing: spec.isFinishRing,
          passOrderIdx: specIdx,
        })
      }

      if (radialRings.length === 0) continue

      // Track rapid jump preview between parts
      const firstEntry =
        radialRings[0].leads.lineInStart ??
        radialRings[0].leads.leadInPoints[0] ??
        radialRings[0].poly[0]
      const lastRing = radialRings[radialRings.length - 1]
      const lastExit =
        lastRing.leads.lineOutEnd ??
        lastRing.leads.leadOutPoints[lastRing.leads.leadOutPoints.length - 1] ??
        lastRing.leads.overlapPoints?.[lastRing.leads.overlapPoints.length - 1] ??
        lastRing.poly[0]

      if (prevExitPt && firstEntry) {
        previewSegments.push({ points: [prevExitPt, firstEntry], closed: false, isRapid: true })
      }
      prevExitPt = lastExit ?? firstEntry ?? prevExitPt

      const filterTol = Math.max(0, params.pathFilterTolerance ?? 0)
      if (isRamp && (rampMethod === 'angle' || rampMethod === 'depth')) {
        for (const ring of radialRings) {
          let moves = buildRampContourMoves(
            ring.poly,
            topZ,
            targetZ,
            safeZ,
            op.feedRate,
            op.plungeRate,
            rampMethod,
            Math.max(0.1, Number(op.rampAngle) || 3),
            Math.max(0.05, Number(op.rampDepth) || 1),
            params
          )
          if (filterTol > 0) {
            const filtered = filterAndFitToolMoves(moves, filterTol, Boolean(params.arcFitting))
            moves = filtered.moves
            optAcc.arcsFitted += filtered.arcsFitted
            optAcc.linesReduced += filtered.segmentsSaved
          }
          passes.push({
            loopId: loop.id,
            zDepth: targetZ,
            isBottomPass: true,
            hasTabs: false,
            moves,
          })
        }
      } else {
        const keepDownRadial =
          op.multiPassesEnabled === true ? op.multiKeepToolDown === true : true
        const splitRingsByPass =
          op.multiPassesEnabled === true &&
          (op.multiPassOrder === 'by-pass' || !keepDownRadial)

        for (let zi = 0; zi < zLevels.length; zi++) {
          const z = zLevels[zi]
          const isBottomPass = zi === zLevels.length - 1
          const applyTabs = op.useTabs && params.tabs.enabled && z < tabTopZ - 1e-4

          // Filter finish rings according to Mastercam Multi Passes finish depth mode
          const activeRings = filterRadialRingsForZPass(radialRings, op, zi, isBottomPass)

          if (activeRings.length === 0) continue

          if (splitRingsByPass) {
            for (const ring of activeRings) {
              let moves = buildMultiRadialPassMoves(
                [ring],
                z,
                tabTopZ,
                safeZ,
                op.feedRate,
                op.plungeRate,
                applyTabs,
                params
              )
              if (filterTol > 0) {
                const filtered = filterAndFitToolMoves(moves, filterTol, Boolean(params.arcFitting))
                moves = filtered.moves
                optAcc.arcsFitted += filtered.arcsFitted
                optAcc.linesReduced += filtered.segmentsSaved
              }
              passes.push({
                loopId: `${loop.id}__mp${ring.passOrderIdx}`,
                zDepth: z,
                isBottomPass,
                hasTabs: applyTabs && ring.tabIntervals.length > 0,
                moves,
              })
            }
          } else {
            let moves = buildMultiRadialPassMoves(
              activeRings,
              z,
              tabTopZ,
              safeZ,
              op.feedRate,
              op.plungeRate,
              applyTabs,
              params
            )

            if (filterTol > 0) {
              const filtered = filterAndFitToolMoves(moves, filterTol, Boolean(params.arcFitting))
              moves = filtered.moves
              optAcc.arcsFitted += filtered.arcsFitted
              optAcc.linesReduced += filtered.segmentsSaved
            }

            passes.push({
              loopId: loop.id,
              zDepth: z,
              isBottomPass,
              hasTabs: applyTabs && activeRings.some((r) => r.tabIntervals.length > 0),
              moves,
            })
          }
        }
      }
    }
  }

  const multiOrderedPasses =
    op.multiPassesEnabled === true && op.multiPassOrder === 'by-pass'
      ? [...passes].sort((a, b) => {
          const ma = Number(a.loopId.split('__mp')[1] ?? 0)
          const mb = Number(b.loopId.split('__mp')[1] ?? 0)
          return ma - mb
        })
      : passes
  const orderedPasses = applyDepthCutOrderAndKeepDown(multiOrderedPasses, op)
  return finalizeOperationToolpath(op, matched.length, orderedPasses, previewSegments, tabs, warnings)
}

// ============================================================================
// 4. Open-Curve / Engraving Operation (Non-Repeating Chaining + Min-Time TSP)
// ============================================================================

function generateOpenEngraveOperation(
  dxf: ParsedDxfResult,
  op: CamOperationConfig,
  topZ: number,
  defaultFinalZ: number,
  safeZ: number,
  params: CamParams,
  optAcc: OptAccumulator
): OperationToolpath {
  const passes: ToolpathPass[] = []
  const previewSegments: PreviewPathSegment[] = []
  const warnings: string[] = []

  const matched = op.enabled ? selectOpenPathsForOperation(dxf, op) : []

  if (op.enabled && matched.length > 0) {
    const targetZ = computeOperationTargetZ(op, topZ, defaultFinalZ)
    const zLevels = computeZLevels(targetZ, op.stepDown, false, topZ)
    const useTrueArcs = params.postDialect === 'fanuc-mcam'

    // Run non-repeating continuous chaining + shortest-time bidirectional TSP
    const opt = chainOpenPathsNonRepeating(matched, { x: 0, y: 0 }, 0.08)
    optAcc.unoptimizedRapidMm += opt.unoptimizedRapidMm
    optAcc.optimizedRapidMm += opt.optimizedRapidMm
    optAcc.openChainCount += opt.chains.length
    optAcc.mergedOpenSegments += opt.mergedSegments
    optAcc.dedupedOpenSegments += opt.dedupedSegments

    let prevEnd: Point2D | null = null

    for (const chain of opt.chains) {
      const pts = chain.points
      if (pts.length < 2) continue

      if (prevEnd) {
        previewSegments.push({ points: [prevEnd, pts[0]], closed: false, isRapid: true })
      }
      previewSegments.push({ points: pts, closed: false })
      prevEnd = pts[pts.length - 1]

      const filterTol = Math.max(0, params.pathFilterTolerance ?? 0)
      for (let zi = 0; zi < zLevels.length; zi++) {
        const z = zLevels[zi]
        const start = pts[0]
        const end = pts[pts.length - 1]
        let moves: ToolMove[] = [{ kind: 'rapid', x: start.x, y: start.y, z: safeZ }]

        if (
          useTrueArcs &&
          params.material.approachHeight > z + 0.5 &&
          params.material.approachHeight < safeZ - 0.1
        ) {
          moves.push({ kind: 'rapid', x: start.x, y: start.y, z: params.material.approachHeight })
        }

        moves.push({ kind: 'plunge', x: start.x, y: start.y, z, feed: op.plungeRate })
        for (let i = 1; i < pts.length; i++) {
          moves.push({ kind: 'cut', x: pts[i].x, y: pts[i].y, z, feed: op.feedRate })
        }

        const openRetractZ = useTrueArcs
          ? computeFastRetractZ(z, params.material.retractHeight, safeZ)
          : null
        if (openRetractZ !== null) {
          moves.push({
            kind: 'retract-feed',
            x: end.x,
            y: end.y,
            z: openRetractZ,
            feed: FANUC_RETRACT_FEED,
          })
        }
        moves.push({ kind: 'rapid', x: end.x, y: end.y, z: safeZ })

        if (filterTol > 0) {
          const filtered = filterAndFitToolMoves(moves, filterTol, Boolean(params.arcFitting))
          moves = filtered.moves
          optAcc.arcsFitted += filtered.arcsFitted
          optAcc.linesReduced += filtered.segmentsSaved
        }

        passes.push({
          loopId: chain.id,
          zDepth: z,
          isBottomPass: zi === zLevels.length - 1,
          hasTabs: false,
          moves,
        })
      }
    }
  }

  return finalizeOperationToolpath(op, matched.length, passes, previewSegments, [], warnings)
}

function finalizeOperationToolpath(
  op: CamOperationConfig,
  matchedCount: number,
  passes: ToolpathPass[],
  previewSegments: PreviewPathSegment[],
  tabs: TabMarker[],
  warnings: string[]
): OperationToolpath {
  const { lengthMm, rapidMm, timeSec } = estimateOperationMetrics(passes)
  return {
    id: op.id,
    kind: op.kind,
    name: op.name,
    color: op.color,
    toolNumber: op.toolNumber,
    toolDiameter: op.toolDiameter,
    spindleSpeed: op.spindleSpeed,
    feedRate: op.feedRate,
    plungeRate: op.plungeRate,
    finishAllowance: op.finishAllowance,
    millingType: op.millingType,
    compensationType: op.compensationType,
    compensationDirection: op.compensationDirection,
    spindleDirection: op.spindleDirection,
    pauseBefore: op.pauseBefore,
    coolant: op.coolant,
    coolantM7: op.coolantM7,
    coolantM8: op.coolantM8,
    coolantM9: op.coolantM9,
    matchedCount,
    passes,
    previewSegments,
    tabs,
    warnings,
    estimatedLengthMm: lengthMm,
    estimatedRapidMm: rapidMm,
    estimatedTimeSec: timeSec,
  }
}

// ============================================================================
// Geometry & Move Helpers
// ============================================================================

function rotateClosedPolygonToUpperRightShoulder(polygon: Point2D[]): Point2D[] {
  if (polygon.length < 3) return polygon
  const box = computeBoundingBox(polygon)
  const target: Point2D = {
    x: box.minX + box.width * 0.642,
    y: box.minY + box.height * 0.962,
  }
  return rotateClosedPolygonToClosestPoint(polygon, target)
}

function computeTabTopZ(params: CamParams, finalDepth: number): number {
  if (params.material.zZeroMode === 'bottom') {
    const raw = finalDepth + params.tabs.height
    return round4(Math.min(params.material.thickness - 0.1, raw))
  }
  const raw = -params.material.thickness + params.tabs.height
  return round4(Math.min(-0.1, raw))
}

function buildTabIntervals(
  offsetPoly: Point2D[],
  sourceLoop: ContourLoop,
  operationId: string,
  toolDiameter: number,
  params: CamParams
): TabInterval[] {
  if (!params.tabs.enabled || params.tabs.count <= 0 || params.tabs.width <= 0) {
    return []
  }

  const perimeter = computePerimeter(offsetPoly)
  if (perimeter < 2) return []

  const count = Math.max(1, Math.round(params.tabs.count))
  const desiredSpan = params.tabs.width + toolDiameter
  const maxSpan = (perimeter / count) * 0.45
  const effectiveSpan = Math.min(desiredSpan, maxSpan)
  const halfSpan = effectiveSpan / 2

  const intervals: TabInterval[] = []
  for (let i = 0; i < count; i++) {
    const centerDist = ((i + 0.5) / count) * perimeter
    const startDist = Math.max(0.2, centerDist - halfSpan)
    const endDist = Math.min(perimeter - 0.2, centerDist + halfSpan)
    if (endDist <= startDist + 0.05) continue

    const sampled = sampleClosedPolygonAtDistance(offsetPoly, centerDist)
    const contourPosition = closestPointOnClosedPolygon(sampled.point, sourceLoop.points)

    const marker: TabMarker = {
      id: `${operationId}-${sourceLoop.id}-tab-${i + 1}`,
      loopId: sourceLoop.id,
      operation: operationId,
      position: { x: round4(sampled.point.x), y: round4(sampled.point.y) },
      contourPosition: { x: round4(contourPosition.x), y: round4(contourPosition.y) },
      width: params.tabs.width,
      height: params.tabs.height,
      startDist,
      endDist,
    }

    intervals.push({ marker, startDist, endDist })
  }

  return intervals.sort((a, b) => a.startDist - b.startDist)
}

/**
 * Compute radial ring offset specs from Mastercam Multi Passes (or legacy xyPasses),
 * shared by both outer contours and inner contours/holes.
 */
function computeRadialRingSpecs(
  op: CamOperationConfig,
  isFinish: boolean
): { extraOffset: number; isFinishRing: boolean; reverseDir: boolean }[] {
  const ringSpecs: { extraOffset: number; isFinishRing: boolean; reverseDir: boolean }[] = []
  if (op.multiPassesEnabled === true) {
    const roughCount = Math.max(0, Math.round(Number(op.multiRoughCount ?? 1) || 0))
    const roughSpacing = Math.max(0, Number(op.multiRoughSpacing ?? 5.0) || 0)
    const finCount = Math.max(0, Math.round(Number(op.multiFinishCount ?? 0) || 0))
    const finSpacing = Math.max(0, Number(op.multiFinishSpacing ?? 0.5) || 0)
    const springCount = Math.max(0, Math.round(Number(op.multiSpringPasses ?? 0) || 0))
    const isZigZag = op.multiRoughDirection === 'zig-zag'

    if (roughCount === 0 && finCount === 0) {
      ringSpecs.push({ extraOffset: 0, isFinishRing: false, reverseDir: false })
    } else {
      const totalFinAllowance = finCount * finSpacing
      for (let r = roughCount - 1; r >= 0; r--) {
        const roughIdx = roughCount - 1 - r
        ringSpecs.push({
          extraOffset: totalFinAllowance + r * roughSpacing,
          isFinishRing: false,
          reverseDir: isZigZag && roughIdx % 2 === 1,
        })
      }
      for (let f = finCount - 1; f >= 0; f--) {
        ringSpecs.push({
          extraOffset: f * finSpacing,
          isFinishRing: true,
          reverseDir: false,
        })
      }
    }
    const springTargetCount =
      op.multiApplyAllFinish === false && finCount === 0 ? 0 : springCount
    for (let s = 0; s < springTargetCount; s++) {
      ringSpecs.push({ extraOffset: 0, isFinishRing: true, reverseDir: false })
    }
  } else if (op.multiPassesEnabled === false) {
    ringSpecs.push({ extraOffset: 0, isFinishRing: isFinish, reverseDir: false })
  } else {
    const xyPasses = Math.max(1, Math.round(op.xyPasses || 1))
    const xyStepOver = Math.max(0, op.xyStepOver || 0)
    for (let k = xyPasses - 1; k >= 0; k--) {
      ringSpecs.push({
        extraOffset: k * xyStepOver,
        isFinishRing: k === 0 && isFinish,
        reverseDir: false,
      })
    }
  }
  return ringSpecs
}

/**
 * Filter radial rings for a given Z pass according to Mastercam Multi Passes "精车路径":
 * - 'all-depths': run all rough & finish rings at every Z depth
 * - 'final-depth': run finish rings only on the final bottom Z pass
 * - 'by-rough-depth': follow rough Z depth cut rule:
 *     * 'every-n-cuts' (每层切削次数): run finish rings every N Z cuts (+ always on final Z)
 *     * 'finish-per-depth' (每层精修次数): run only the last M finish rings on intermediate Z cuts (+ all on final Z)
 */
function filterRadialRingsForZPass<T extends { isFinishRing: boolean }>(
  radialRings: T[],
  op: CamOperationConfig,
  zIndex: number,
  isBottomPass: boolean
): T[] {
  if (op.multiPassesEnabled !== true || isBottomPass) {
    return radialRings
  }
  const mode = op.multiFinishDepthMode ?? 'all-depths'
  if (mode === 'all-depths') {
    return radialRings
  }
  const roughRings = radialRings.filter((r) => !r.isFinishRing)
  if (mode === 'final-depth') {
    return roughRings
  }

  // mode === 'by-rough-depth'
  const finishRings = radialRings.filter((r) => r.isFinishRing)
  if (finishRings.length === 0) return radialRings

  const rule = op.multiRoughDepthRule ?? 'every-n-cuts'
  if (rule === 'every-n-cuts') {
    const interval = Math.round(Number(op.multiRoughDepthInterval ?? 1) || 0)
    if (interval <= 0) return roughRings
    return (zIndex + 1) % interval === 0 ? radialRings : roughRings
  }

  // rule === 'finish-per-depth'
  const finPerDepth = Math.max(0, Math.round(Number(op.multiRoughDepthFinishCount ?? 1) || 0))
  if (finPerDepth <= 0) return roughRings
  if (finPerDepth >= finishRings.length) return radialRings
  return [...roughRings, ...finishRings.slice(finishRings.length - finPerDepth)]
}

/**
 * Compute incremental fast G1 retract Z above current cutting depth (Mastercam Fanuc style: cutZ + retractHeight).
 * Matches production NC: Z0 -> Z6. F8000., Z1.8 -> Z7.8 F8000.
 */
function computeFastRetractZ(cutZ: number, retractHeight: number, safeZ: number): number | null {
  if (retractHeight <= 0.05) return null
  const target = round4(Math.min(safeZ - 0.1, cutZ + retractHeight))
  return target > cutZ + 0.1 ? target : null
}

/**
 * Build tangent circular arc + straight-line lead-in and lead-out curves with configurable
 * sweep angle (default 90°) and closed-contour overlap distance past polygon[0],
 * curving strictly into waste stock (outward for outer contours, inward for inner holes).
 */
export function buildTangentArcLeadInOut(
  polygon: Point2D[],
  leadRadius = 2.0,
  chordTolerance = DEFAULT_CHORD_TOLERANCE,
  includeTangentLine = false,
  leadLineLength?: number,
  isInner = false,
  arcSweepDeg = 90,
  overlapMm = 0
): LeadInOutGeometry {
  const lineLen =
    leadLineLength !== undefined
      ? Math.max(0, leadLineLength)
      : includeTangentLine
        ? Math.max(0, leadRadius)
        : 0
  const effOverlapRaw = Math.max(0, Number.isFinite(overlapMm) ? overlapMm : 0)

  if (polygon.length < 3 || (leadRadius <= 0.05 && lineLen <= 0.05 && effOverlapRaw <= 0.005)) {
    return { leadInPoints: [], leadOutPoints: [] }
  }

  const p0 = polygon[0]
  const p1 = polygon[1]
  const edgeLen = dist2D(p0, p1)
  if (edgeLen < EPSILON) {
    return { leadInPoints: [], leadOutPoints: [] }
  }

  const tx = (p1.x - p0.x) / edgeLen
  const ty = (p1.y - p0.y) / edgeLen

  const signedArea = computeSignedArea(polygon)
  const isCcw = signedArea > 0
  const sideSign = isInner ? -1 : 1
  const nx = (isCcw ? ty : -ty) * sideSign
  const ny = (isCcw ? -tx : tx) * sideSign

  // Compute closed-contour overlap points past p0 (if overlapMm > 0)
  let exitPoint: Point2D = p0
  let exitTx = tx
  let exitTy = ty
  let overlapPoints: Point2D[] | undefined

  if (effOverlapRaw > 0.005) {
    const perimeter = computePerimeter(polygon)
    if (perimeter > EPSILON) {
      const targetOverlap = Math.min(effOverlapRaw, perimeter * 0.95)
      const pts: Point2D[] = []
      let rem = targetOverlap
      for (let i = 0; i < polygon.length; i++) {
        const a = polygon[i]
        const b = polygon[(i + 1) % polygon.length]
        const segLen = dist2D(a, b)
        if (segLen <= EPSILON) continue
        if (rem <= segLen + 1e-6) {
          const frac = Math.min(1, Math.max(0, rem / segLen))
          exitPoint = {
            x: round4(a.x + (b.x - a.x) * frac),
            y: round4(a.y + (b.y - a.y) * frac),
          }
          exitTx = (b.x - a.x) / segLen
          exitTy = (b.y - a.y) / segLen
          if (pts.length === 0 || dist2D(pts[pts.length - 1], exitPoint) > 1e-4) {
            pts.push(exitPoint)
          }
          break
        }
        pts.push({ x: round4(b.x), y: round4(b.y) })
        rem -= segLen
      }
      if (pts.length > 0) {
        overlapPoints = pts
      }
    }
  }

  const nxOut = (isCcw ? exitTy : -exitTy) * sideSign
  const nyOut = (isCcw ? -exitTx : exitTx) * sideSign

  // Overlap-only (no lead-in/out line or arc)
  if (leadRadius <= 0.05 && lineLen <= 0.05) {
    return {
      leadInPoints: [],
      leadOutPoints: [],
      overlapPoints,
    }
  }

  // Pure straight-line perpendicular lead-in & lead-out when arc radius is 0
  if (leadRadius <= 0.05 && lineLen > 0.05) {
    const lineInPt: Point2D = {
      x: round4(p0.x + nx * lineLen),
      y: round4(p0.y + ny * lineLen),
    }
    const lineOutPt: Point2D = {
      x: round4(exitPoint.x + nxOut * lineLen),
      y: round4(exitPoint.y + nyOut * lineLen),
    }
    return {
      leadInPoints: [lineInPt, p0],
      leadOutPoints: [exitPoint, lineOutPt],
      overlapPoints,
      lineInStart: lineInPt,
      lineOutEnd: lineOutPt,
    }
  }

  const effSweepDeg = Math.max(1, Math.min(180, Number.isFinite(arcSweepDeg) && arcSweepDeg > 0 ? arcSweepDeg : 90))
  const sweepRad = (effSweepDeg * Math.PI) / 180

  const arcCcw = isInner ? isCcw : !isCcw
  const arcCw = !arcCcw

  // Entry arc centered at cxIn, cyIn (tangent to contour at p0)
  const cxIn = round4(p0.x + nx * leadRadius)
  const cyIn = round4(p0.y + ny * leadRadius)
  const angleMidIn = Math.atan2(-ny, -nx)
  const angleInStart = arcCcw ? angleMidIn - sweepRad : angleMidIn + sweepRad

  const arcInPts = discretizeArc(
    cxIn,
    cyIn,
    leadRadius,
    angleInStart,
    angleMidIn,
    arcCcw,
    chordTolerance,
    true
  ).map((p) => ({ x: round4(p.x), y: round4(p.y) }))
  if (arcInPts.length > 0) {
    arcInPts[arcInPts.length - 1] = { x: p0.x, y: p0.y }
  }

  // Exit arc centered at cxOut, cyOut (tangent to contour at exitPoint)
  const cxOut = round4(exitPoint.x + nxOut * leadRadius)
  const cyOut = round4(exitPoint.y + nyOut * leadRadius)
  const angleMidOut = Math.atan2(-nyOut, -nxOut)
  const angleOutEnd = arcCcw ? angleMidOut + sweepRad : angleMidOut - sweepRad

  const arcOutPts = discretizeArc(
    cxOut,
    cyOut,
    leadRadius,
    angleMidOut,
    angleOutEnd,
    arcCcw,
    chordTolerance,
    true
  ).map((p) => ({ x: round4(p.x), y: round4(p.y) }))
  if (arcOutPts.length > 0) {
    arcOutPts[0] = { x: exitPoint.x, y: exitPoint.y }
  }

  const arcInStart: Point2D = arcInPts[0] ?? {
    x: round4(cxIn + Math.cos(angleInStart) * leadRadius),
    y: round4(cyIn + Math.sin(angleInStart) * leadRadius),
  }
  const arcOutEnd: Point2D = arcOutPts[arcOutPts.length - 1] ?? {
    x: round4(cxOut + Math.cos(angleOutEnd) * leadRadius),
    y: round4(cyOut + Math.sin(angleOutEnd) * leadRadius),
  }

  const arcInMeta: ArcMoveMeta = {
    cw: arcCw,
    cx: cxIn,
    cy: cyIn,
    i: round4(cxIn - arcInStart.x),
    j: round4(cyIn - arcInStart.y),
    radius: leadRadius,
  }
  const arcOutMeta: ArcMoveMeta = {
    cw: arcCw,
    cx: cxOut,
    cy: cyOut,
    i: round4(cxOut - exitPoint.x),
    j: round4(cyOut - exitPoint.y),
    radius: leadRadius,
  }

  if (lineLen > 0.05) {
    // Tangent vectors at arc start / arc end so straight lines are strictly G1-tangent for ANY sweep angle
    const tanInX = arcCcw ? -Math.sin(angleInStart) : Math.sin(angleInStart)
    const tanInY = arcCcw ? Math.cos(angleInStart) : -Math.cos(angleInStart)
    const tanOutX = arcCcw ? -Math.sin(angleOutEnd) : Math.sin(angleOutEnd)
    const tanOutY = arcCcw ? Math.cos(angleOutEnd) : -Math.cos(angleOutEnd)

    const lineInStart: Point2D = {
      x: round4(arcInStart.x - tanInX * lineLen),
      y: round4(arcInStart.y - tanInY * lineLen),
    }
    const lineOutEnd: Point2D = {
      x: round4(arcOutEnd.x + tanOutX * lineLen),
      y: round4(arcOutEnd.y + tanOutY * lineLen),
    }
    return {
      leadInPoints: [lineInStart, ...arcInPts],
      leadOutPoints: [...arcOutPts, lineOutEnd],
      overlapPoints,
      lineInStart,
      arcInStart,
      arcInMeta,
      arcOutEnd,
      arcOutMeta,
      lineOutEnd,
    }
  }

  return {
    leadInPoints: arcInPts,
    leadOutPoints: arcOutPts,
    overlapPoints,
    arcInStart,
    arcInMeta,
    arcOutEnd,
    arcOutMeta,
  }
}

function buildMultiRadialPassMoves(
  radialRings: {
    poly: Point2D[]
    leads: LeadInOutGeometry
    tabIntervals: TabInterval[]
  }[],
  zDepth: number,
  tabTopZ: number,
  safeZ: number,
  feedRate: number,
  plungeRate: number,
  applyTabs: boolean,
  params: CamParams
): ToolMove[] {
  const moves: ToolMove[] = []
  if (radialRings.length === 0) return moves

  const useTrueArcs = params.postDialect === 'fanuc-mcam'
  const firstRing = radialRings[0]
  const firstEntry =
    firstRing.leads.lineInStart ?? firstRing.leads.leadInPoints[0] ?? firstRing.poly[0]

  moves.push({ kind: 'rapid', x: firstEntry.x, y: firstEntry.y, z: safeZ })
  if (
    useTrueArcs &&
    params.material.approachHeight > zDepth + 0.5 &&
    params.material.approachHeight < safeZ - 0.1
  ) {
    moves.push({
      kind: 'rapid',
      x: firstEntry.x,
      y: firstEntry.y,
      z: params.material.approachHeight,
    })
  }
  moves.push({ kind: 'plunge', x: firstEntry.x, y: firstEntry.y, z: zDepth, feed: plungeRate })

  let lastXY = firstEntry

  for (let rIdx = 0; rIdx < radialRings.length; rIdx++) {
    const { poly, leads, tabIntervals } = radialRings[rIdx]
    const entry = leads.lineInStart ?? leads.leadInPoints[0] ?? poly[0]

    if (rIdx > 0 && dist2D(lastXY, entry) > 1e-4) {
      moves.push({ kind: 'lead-in', x: entry.x, y: entry.y, z: zDepth, feed: feedRate })
    }

    if (useTrueArcs && leads.arcInStart && leads.arcInMeta) {
      if (leads.lineInStart && dist2D(entry, leads.arcInStart) > 1e-4) {
        moves.push({
          kind: 'lead-in',
          x: leads.arcInStart.x,
          y: leads.arcInStart.y,
          z: zDepth,
          feed: feedRate,
        })
      }
      moves.push({
        kind: 'lead-in',
        x: poly[0].x,
        y: poly[0].y,
        z: zDepth,
        feed: feedRate,
        arc: leads.arcInMeta,
      })
    } else if (leads.leadInPoints.length >= 2) {
      for (let i = 1; i < leads.leadInPoints.length; i++) {
        moves.push({
          kind: 'lead-in',
          x: leads.leadInPoints[i].x,
          y: leads.leadInPoints[i].y,
          z: zDepth,
          feed: feedRate,
        })
      }
    }

    if (applyTabs && tabIntervals.length > 0) {
      moves.push(
        ...buildContourCutMovesWithTabs(poly, zDepth, tabTopZ, feedRate, plungeRate, tabIntervals)
      )
    } else {
      for (let i = 1; i < poly.length; i++) {
        moves.push({ kind: 'cut', x: poly[i].x, y: poly[i].y, z: zDepth, feed: feedRate })
      }
      moves.push({ kind: 'cut', x: poly[0].x, y: poly[0].y, z: zDepth, feed: feedRate })
    }

    let exitPt = poly[0]
    if (leads.overlapPoints && leads.overlapPoints.length > 0) {
      for (const ovPt of leads.overlapPoints) {
        moves.push({ kind: 'cut', x: ovPt.x, y: ovPt.y, z: zDepth, feed: feedRate })
        exitPt = ovPt
      }
    }
    if (useTrueArcs && leads.arcOutEnd && leads.arcOutMeta) {
      moves.push({
        kind: 'lead-out',
        x: leads.arcOutEnd.x,
        y: leads.arcOutEnd.y,
        z: zDepth,
        feed: feedRate,
        arc: leads.arcOutMeta,
      })
      exitPt = leads.arcOutEnd
      if (leads.lineOutEnd && dist2D(exitPt, leads.lineOutEnd) > 1e-4) {
        moves.push({
          kind: 'lead-out',
          x: leads.lineOutEnd.x,
          y: leads.lineOutEnd.y,
          z: zDepth,
          feed: feedRate,
        })
        exitPt = leads.lineOutEnd
      }
    } else if (leads.leadOutPoints.length >= 2) {
      for (let i = 1; i < leads.leadOutPoints.length; i++) {
        moves.push({
          kind: 'lead-out',
          x: leads.leadOutPoints[i].x,
          y: leads.leadOutPoints[i].y,
          z: zDepth,
          feed: feedRate,
        })
      }
      exitPt = leads.leadOutPoints[leads.leadOutPoints.length - 1]
    }

    lastXY = exitPt
  }

  const multiRetractZ = useTrueArcs
    ? computeFastRetractZ(zDepth, params.material.retractHeight, safeZ)
    : null
  if (multiRetractZ !== null) {
    moves.push({
      kind: 'retract-feed',
      x: lastXY.x,
      y: lastXY.y,
      z: multiRetractZ,
      feed: FANUC_RETRACT_FEED,
    })
  }
  moves.push({ kind: 'rapid', x: lastXY.x, y: lastXY.y, z: safeZ })

  return moves
}

function buildSimpleClosedPassMoves(
  polygon: Point2D[],
  zDepth: number,
  safeZ: number,
  feedRate: number,
  plungeRate: number,
  params: CamParams
): ToolMove[] {
  const moves: ToolMove[] = []
  if (polygon.length < 2) return moves

  const useTrueArcs = params.postDialect === 'fanuc-mcam'
  const start = polygon[0]
  moves.push({ kind: 'rapid', x: start.x, y: start.y, z: safeZ })
  if (
    useTrueArcs &&
    params.material.approachHeight > zDepth + 0.5 &&
    params.material.approachHeight < safeZ - 0.1
  ) {
    moves.push({ kind: 'rapid', x: start.x, y: start.y, z: params.material.approachHeight })
  }
  moves.push({ kind: 'plunge', x: start.x, y: start.y, z: zDepth, feed: plungeRate })

  for (let i = 1; i < polygon.length; i++) {
    moves.push({ kind: 'cut', x: polygon[i].x, y: polygon[i].y, z: zDepth, feed: feedRate })
  }
  moves.push({ kind: 'cut', x: start.x, y: start.y, z: zDepth, feed: feedRate })

  const simpleRetractZ = useTrueArcs
    ? computeFastRetractZ(zDepth, params.material.retractHeight, safeZ)
    : null
  if (simpleRetractZ !== null) {
    moves.push({
      kind: 'retract-feed',
      x: start.x,
      y: start.y,
      z: simpleRetractZ,
      feed: FANUC_RETRACT_FEED,
    })
  }
  moves.push({ kind: 'rapid', x: start.x, y: start.y, z: safeZ })
  return moves
}

/**
 * Continuous 3D helical/ramping closed-contour pass (Mastercam 2D Ramp by Angle or Depth).
 * Smoothly descends along the contour from topZ down to targetZ, then runs one final flat
 * pass at targetZ to clean the bottom before retracting cleanly.
 */
function buildRampContourMoves(
  polygon: Point2D[],
  topZ: number,
  targetZ: number,
  safeZ: number,
  feedRate: number,
  plungeRate: number,
  rampMethod: 'angle' | 'depth',
  rampAngleDeg: number,
  rampDepthMm: number,
  params: CamParams
): ToolMove[] {
  if (polygon.length < 2) return []
  const start = polygon[0]
  const totalDrop = Math.max(0, topZ - targetZ)
  if (totalDrop < 1e-4) {
    return buildSimpleClosedPassMoves(polygon, targetZ, safeZ, feedRate, plungeRate, params)
  }

  const perimeter = Math.max(1e-3, computePerimeter(polygon))
  const zDropPerMm =
    rampMethod === 'angle'
      ? Math.tan((Math.min(85, Math.max(0.1, rampAngleDeg)) * Math.PI) / 180)
      : Math.max(0.05, rampDepthMm) / perimeter

  const useTrueArcs = params.postDialect === 'fanuc-mcam'
  const moves: ToolMove[] = [{ kind: 'rapid', x: start.x, y: start.y, z: safeZ }]
  if (
    useTrueArcs &&
    params.material.approachHeight > topZ + 0.5 &&
    params.material.approachHeight < safeZ - 0.1
  ) {
    moves.push({ kind: 'rapid', x: start.x, y: start.y, z: params.material.approachHeight })
  }
  moves.push({ kind: 'plunge', x: start.x, y: start.y, z: topZ, feed: plungeRate })

  let curZ = topZ
  const maxRevs = 200
  const n = polygon.length
  let rev = 0
  let lastIdx = 0

  while (curZ > targetZ + 1e-4 && rev < maxRevs) {
    rev++
    for (let i = 0; i < n; i++) {
      const a = polygon[i]
      const b = polygon[(i + 1) % n]
      const segLen = dist2D(a, b)
      if (segLen <= EPSILON) continue
      const nextZ = Math.max(targetZ, round4(curZ - segLen * zDropPerMm))
      moves.push({ kind: 'cut', x: b.x, y: b.y, z: nextZ, feed: feedRate })
      curZ = nextZ
      lastIdx = (i + 1) % n
      if (curZ <= targetZ + 1e-4) break
    }
  }

  // Final full flat pass at targetZ starting from where ramp reached bottom
  for (let step = 0; step < n; step++) {
    const nextPt = polygon[(lastIdx + step + 1) % n]
    moves.push({ kind: 'cut', x: nextPt.x, y: nextPt.y, z: targetZ, feed: feedRate })
  }

  const exitPt = polygon[lastIdx]
  const rampRetractZ = useTrueArcs
    ? computeFastRetractZ(targetZ, params.material.retractHeight, safeZ)
    : null
  if (rampRetractZ !== null) {
    moves.push({
      kind: 'retract-feed',
      x: exitPt.x,
      y: exitPt.y,
      z: rampRetractZ,
      feed: FANUC_RETRACT_FEED,
    })
  }
  moves.push({ kind: 'rapid', x: exitPt.x, y: exitPt.y, z: safeZ })
  return moves
}

/**
 * Compute Z cutting levels supporting Mastercam Depth Cuts (轴向分层切削):
 * - When depthCutsEnabled === true: uses depthMaxRoughStep, depthFinishCount, depthFinishStep,
 *   and depthCutDirection ('step-down' even division vs 'step-by-value' fixed step increments).
 * - When depthCutsEnabled === false: single full-depth pass (unless ramp vertical plunge).
 * - When depthCutsEnabled === undefined (legacy profiles/tests): falls back to computeZLevels.
 */
function computeOperationZLevels(
  op: CamOperationConfig,
  targetZ: number,
  topZ: number,
  forceSinglePass: boolean,
  fallbackStepDown: number
): number[] {
  if (op.depthCutsEnabled === true) {
    const totalDepth = Math.max(0, topZ - targetZ)
    if (totalDepth <= 1e-4) return [round4(targetZ)]

    const finCount = Math.max(0, Math.round(Number(op.depthFinishCount) || 0))
    const finStep = Math.max(0, Number(op.depthFinishStep) || 0)
    const totalFinDepth = Math.min(totalDepth, finCount * finStep)
    const roughBottomZ = round4(targetZ + totalFinDepth)
    const roughDepth = Math.max(0, topZ - roughBottomZ)
    const maxRoughStep = Math.max(0.05, Number(op.depthMaxRoughStep) || 2.0)
    const levels: number[] = []

    if (roughDepth > 1e-4) {
      if (op.depthCutDirection === 'step-by-value') {
        let curZ = topZ
        let guard = 0
        while (curZ > roughBottomZ + 1e-4 && guard < 300) {
          guard++
          curZ = Math.max(roughBottomZ, round4(curZ - maxRoughStep))
          levels.push(curZ)
        }
      } else {
        const roughPasses = Math.max(1, Math.ceil(roughDepth / maxRoughStep - 1e-6))
        for (let i = 1; i <= roughPasses; i++) {
          const z = i === roughPasses ? roughBottomZ : round4(topZ - (roughDepth * i) / roughPasses)
          levels.push(z)
        }
      }
    }

    if (finCount > 0 && finStep > 1e-4) {
      for (let fi = 1; fi <= finCount; fi++) {
        const z = fi === finCount ? round4(targetZ) : round4(roughBottomZ - finStep * fi)
        const clamped = Math.max(round4(targetZ), z)
        if (levels.length === 0 || Math.abs(levels[levels.length - 1] - clamped) > 1e-4) {
          levels.push(clamped)
        }
      }
    }

    if (levels.length === 0 || Math.abs(levels[levels.length - 1] - round4(targetZ)) > 1e-4) {
      levels.push(round4(targetZ))
    }
    return levels
  }

  if (op.depthCutsEnabled === false) {
    if (op.millingType === 'ramp' && op.rampMethod === 'plunge') {
      return computeZLevels(targetZ, fallbackStepDown, false, topZ)
    }
    return [round4(targetZ)]
  }

  return computeZLevels(targetZ, fallbackStepDown, forceSinglePass, topZ)
}

/**
 * Apply Mastercam Depth Cut ordering (依照外形 by-contour vs 依照深度 by-depth)
 * and Keep Tool Down (不提刀) between consecutive Z layers on the same contour.
 */
function applyDepthCutOrderAndKeepDown(
  passes: ToolpathPass[],
  op: CamOperationConfig
): ToolpathPass[] {
  if (!op.depthCutsEnabled || passes.length <= 1) return passes

  if (op.depthCutOrder === 'by-depth') {
    return [...passes].sort((a, b) => b.zDepth - a.zDepth)
  }

  // by-contour + keep tool down: skip safe-Z retract/approach between consecutive Z passes of same loop
  if (op.depthKeepToolDown === true) {
    const out: ToolpathPass[] = passes.map((p) => ({ ...p, moves: [...p.moves] }))
    for (let i = 1; i < out.length; i++) {
      const prev = out[i - 1]
      const cur = out[i]
      if (prev.loopId !== cur.loopId) continue
      if (prev.moves.length < 2 || cur.moves.length < 2) continue

      // Trim trailing retract-feed / rapid moves on previous layer
      while (
        prev.moves.length > 1 &&
        (prev.moves[prev.moves.length - 1].kind === 'rapid' ||
          prev.moves[prev.moves.length - 1].kind === 'retract-feed')
      ) {
        prev.moves.pop()
      }

      // Trim leading rapid approach moves on next layer so cutter plunges directly to next Z
      while (cur.moves.length > 1 && cur.moves[0].kind === 'rapid') {
        cur.moves.shift()
      }
    }
    return out
  }

  return passes
}

function buildContourCutMovesWithTabs(
  polygon: Point2D[],
  zDepth: number,
  tabTopZ: number,
  feedRate: number,
  plungeRate: number,
  tabIntervals: TabInterval[]
): ToolMove[] {
  const moves: ToolMove[] = []
  const n = polygon.length
  let distAcc = 0
  let tabIdx = 0
  let inTab = false

  for (let i = 0; i < n; i++) {
    const a = polygon[i]
    const b = polygon[(i + 1) % n]
    const segLen = dist2D(a, b)
    if (segLen <= EPSILON) continue

    const segStart = distAcc
    const segEnd = distAcc + segLen

    while (tabIdx < tabIntervals.length) {
      const tab = tabIntervals[tabIdx]

      if (!inTab && tab.startDist <= segEnd + 1e-6) {
        const t = Math.max(0, Math.min(1, (tab.startDist - segStart) / segLen))
        const px = round4(a.x + (b.x - a.x) * t)
        const py = round4(a.y + (b.y - a.y) * t)

        moves.push({ kind: 'cut', x: px, y: py, z: zDepth, feed: feedRate })
        moves.push({ kind: 'tab-up', x: px, y: py, z: tabTopZ, feed: plungeRate })
        inTab = true
      }

      if (inTab && tab.endDist <= segEnd + 1e-6) {
        const t = Math.max(0, Math.min(1, (tab.endDist - segStart) / segLen))
        const px = round4(a.x + (b.x - a.x) * t)
        const py = round4(a.y + (b.y - a.y) * t)

        moves.push({ kind: 'tab-cut', x: px, y: py, z: tabTopZ, feed: feedRate })
        moves.push({ kind: 'tab-down', x: px, y: py, z: zDepth, feed: plungeRate })
        inTab = false
        tabIdx++
        continue
      }

      break
    }

    if (inTab) {
      moves.push({ kind: 'tab-cut', x: b.x, y: b.y, z: tabTopZ, feed: feedRate })
    } else {
      moves.push({ kind: 'cut', x: b.x, y: b.y, z: zDepth, feed: feedRate })
    }

    distAcc = segEnd
  }

  return moves
}

function estimateOperationMetrics(passes: ToolpathPass[]): {
  lengthMm: number
  rapidMm: number
  timeSec: number
} {
  let lengthMm = 0
  let rapidMm = 0
  let timeSec = 0
  let lastPassExit: ToolMove | null = null

  for (const pass of passes) {
    let prev: ToolMove | null = lastPassExit
    for (const move of pass.moves) {
      if (prev) {
        const d = move.arc
          ? computeExactArcLength(prev, move)
          : Math.hypot(move.x - prev.x, move.y - prev.y, move.z - prev.z)
        const feed = move.kind === 'rapid' ? RAPID_FEED_MM_MIN : Math.max(50, move.feed ?? 1000)
        if (move.kind === 'rapid') {
          rapidMm += d
        } else if (move.kind !== 'retract-feed') {
          lengthMm += d
        }
        timeSec += (d / feed) * 60
      }
      prev = move
    }
    if (pass.moves.length > 0) {
      lastPassExit = pass.moves[pass.moves.length - 1]
    }
  }

  return {
    lengthMm: round4(lengthMm),
    rapidMm: round4(rapidMm),
    timeSec: Math.round(timeSec),
  }
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000
}

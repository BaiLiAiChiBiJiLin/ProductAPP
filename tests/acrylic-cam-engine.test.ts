import { describe, expect, it } from 'vitest'
import {
  buildTangentArcLeadInOut,
  chainOpenPathsNonRepeating,
  computeBoundingBox,
  computeZLevels,
  createDefaultCamParams,
  createDefaultOperationPresets,
  createDefaultToolLibrary,
  createDiamondPolishCamParams,
  createOperationTemplate,
  createProduction3OpFanucParams,
  discretizeArc,
  discretizeCircle,
  dist2D,
  filterAndFitToolMoves,
  generateCamToolpaths,
  generateNcFiles,
  isPointInPolygon,
  offsetPolygonWithClipper,
  optimizeItemsMinTime,
  parseBackupBundle,
  parseDxfContent,
  parseGcodeForBackplot,
  SAMPLE_DXF_PRESETS,
  serializeBackupBundle,
} from '../src/modules/acrylic-cam/cam'

describe('AcrylicCAM Core Engine', () => {
  it('discretizes arcs within 0.05mm chord height tolerance', () => {
    const r = 10
    const pts = discretizeArc(0, 0, r, 0, Math.PI / 2, true, 0.05, true)
    expect(pts.length).toBeGreaterThanOrEqual(4)
    for (let i = 0; i < pts.length - 1; i++) {
      const mid = {
        x: (pts[i].x + pts[i + 1].x) / 2,
        y: (pts[i].y + pts[i + 1].y) / 2,
      }
      const sagitta = r - Math.hypot(mid.x, mid.y)
      expect(sagitta).toBeLessThanOrEqual(0.0501)
    }
  })

  it('parses classic keychain DXF, stitches LINE+ARC outer loop, filters open lines, and zeros bottom-left', () => {
    const sample = SAMPLE_DXF_PRESETS[0]
    const parsed = parseDxfContent(sample.dxfContent, 'bottom-left')

    expect(parsed.outerLoops.length).toBe(1)
    expect(parsed.holeLoops.length).toBe(2)
    expect(parsed.stats.filteredOpen).toBe(2)

    // Bottom-left normalized to (0, 0), original dimensions 44 x 60 mm
    expect(parsed.normalizedBBox.minX).toBeCloseTo(0, 2)
    expect(parsed.normalizedBBox.minY).toBeCloseTo(0, 2)
    expect(parsed.normalizedBBox.width).toBeCloseTo(44, 1)
    expect(parsed.normalizedBBox.height).toBeCloseTo(60, 1)
  })

  it('supports center-origin normalization', () => {
    const sample = SAMPLE_DXF_PRESETS[0]
    const parsed = parseDxfContent(sample.dxfContent, 'center')
    expect((parsed.normalizedBBox.minX + parsed.normalizedBBox.maxX) / 2).toBeCloseTo(0, 2)
    expect((parsed.normalizedBBox.minY + parsed.normalizedBBox.maxY) / 2).toBeCloseTo(0, 2)
  })

  it('offsets polygons accurately outward and inward using Clipper2', () => {
    // 20x20 square centered at (10,10)
    const square = [
      { x: 0, y: 0 },
      { x: 20, y: 0 },
      { x: 20, y: 20 },
      { x: 0, y: 20 },
    ]
    const expanded = offsetPolygonWithClipper(square, 1.65)
    expect(expanded.length).toBe(1)
    const expBox = computeBoundingBox(expanded[0])
    expect(expBox.width).toBeCloseTo(23.3, 1)
    expect(expBox.height).toBeCloseTo(23.3, 1)

    const shrunk = offsetPolygonWithClipper(square, -0.75)
    expect(shrunk.length).toBe(1)
    const shrBox = computeBoundingBox(shrunk[0])
    expect(shrBox.width).toBeCloseTo(18.5, 1)
    expect(shrBox.height).toBeCloseTo(18.5, 1)
  })

  it('computes multi-pass and single-pass Z levels correctly', () => {
    expect(computeZLevels(-3.2, 1.0, false)).toEqual([-1, -2, -3, -3.2])
    expect(computeZLevels(-3.2, 1.5, false)).toEqual([-1.5, -3, -3.2])
    expect(computeZLevels(-3.2, 1.5, true)).toEqual([-3.2])
  })

  it('generates outward tangent 2mm arc lead-in and lead-out', () => {
    const cwSquare = [
      { x: 10, y: 0 },
      { x: 0, y: 0 },
      { x: 0, y: 20 },
      { x: 20, y: 20 },
      { x: 20, y: 0 },
    ]
    const { leadInPoints, leadOutPoints } = buildTangentArcLeadInOut(cwSquare, 2.0)
    expect(leadInPoints.length).toBeGreaterThanOrEqual(4)
    expect(leadOutPoints.length).toBeGreaterThanOrEqual(4)
    // Entry and exit endpoints must lie outside the part (y < 0)
    expect(isPointInPolygon(leadInPoints[0], cwSquare)).toBe(false)
    expect(isPointInPolygon(leadOutPoints[leadOutPoints.length - 1], cwSquare)).toBe(false)
    expect(dist2D(leadInPoints[leadInPoints.length - 1], cwSquare[0])).toBeLessThan(1e-3)
    expect(dist2D(leadOutPoints[0], cwSquare[0])).toBeLessThan(1e-3)
  })

  it('generates full 3-operation toolpaths with tabs and valid NcStudio/Mach3 G-code', () => {
    const sample = SAMPLE_DXF_PRESETS[0]
    const parsed = parseDxfContent(sample.dxfContent, 'bottom-left')
    const params = createDefaultCamParams()
    const result = generateCamToolpaths(parsed, params)

    expect(result.finalDepth).toBeCloseTo(-3.2, 3)

    // Op 1: 2 holes x 4 Z passes = 8 passes
    expect(result.hole.passes.length).toBe(8)
    // Op 2: 1 outer x 3 Z passes (-1.5, -3.0, -3.2) = 3 passes, bottom passes have tabs
    expect(result.rough.passes.length).toBe(3)
    expect(result.rough.passes[0].hasTabs).toBe(false)
    expect(result.rough.passes[2].hasTabs).toBe(true)
    expect(result.rough.tabs.length).toBe(2)

    // Op 3: 1 outer x 1 full-depth pass (-3.2), with 2mm lead-in/out & tabs
    expect(result.finish.passes.length).toBe(1)
    expect(result.finish.passes[0].zDepth).toBeCloseTo(-3.2, 3)
    expect(result.finish.passes[0].hasTabs).toBe(true)
    const finishMoves = result.finish.passes[0].moves
    expect(finishMoves.some((m) => m.kind === 'lead-in')).toBe(true)
    expect(finishMoves.some((m) => m.kind === 'lead-out')).toBe(true)
    expect(finishMoves.some((m) => m.kind === 'tab-up' && Math.abs(m.z - -2.5) < 1e-3)).toBe(true)

    // Mode A (manual-zip): 3 files
    const modeAFiles = generateNcFiles(result, 'keychain.dxf', parsed, params)
    expect(modeAFiles.map((f) => f.filename)).toEqual([
      '01_开孔_T1.nc',
      '02_切边_T2.nc',
      '03_精修_T3.nc',
    ])
    for (const file of modeAFiles) {
      expect(file.content).toContain('G90 G54 G17 G21')
      expect(file.content).toContain('M03 S')
      expect(file.content).toContain('M05')
      expect(file.content).toContain('M30')
    }

    // Mode B (atc-single): 1 merged file with M05 / G00 Z20.000 / M06 T2 & T3
    params.exportMode = 'atc-single'
    const modeBFiles = generateNcFiles(result, 'keychain.dxf', parsed, params)
    expect(modeBFiles.length).toBe(1)
    expect(modeBFiles[0].content).toContain('M06 T1')
    expect(modeBFiles[0].content).toContain('M05\r\nG00 Z20.000\r\nM06 T2')
    expect(modeBFiles[0].content).toContain('M05\r\nG00 Z20.000\r\nM06 T3')
  })

  it('parses SPLINE (CorelDRAW/AI cubic Bezier), ELLIPSE, and INSERT block references', () => {
    const splineAndBlockDxf = [
      '0', 'SECTION', '2', 'BLOCKS',
      '0', 'BLOCK', '2', 'KEYCHAIN_BLK', '10', '0.0', '20', '0.0', '30', '0.0',
      // 4 connected cubic Bezier SPLINE segments forming a 40x40 pillow-square outer contour
      '0', 'SPLINE', '70', '8', '71', '3', '72', '8', '73', '4',
      '40', '0', '40', '0', '40', '0', '40', '0', '40', '1', '40', '1', '40', '1', '40', '1',
      '10', '0', '20', '0', '30', '0',
      '10', '15', '20', '-4', '30', '0',
      '10', '25', '20', '-4', '30', '0',
      '10', '40', '20', '0', '30', '0',
      '0', 'SPLINE', '70', '8', '71', '3', '72', '8', '73', '4',
      '40', '0', '40', '0', '40', '0', '40', '0', '40', '1', '40', '1', '40', '1', '40', '1',
      '10', '40', '20', '0', '30', '0',
      '10', '44', '20', '15', '30', '0',
      '10', '44', '20', '25', '30', '0',
      '10', '40', '20', '40', '30', '0',
      '0', 'SPLINE', '70', '8', '71', '3', '72', '8', '73', '4',
      '40', '0', '40', '0', '40', '0', '40', '0', '40', '1', '40', '1', '40', '1', '40', '1',
      '10', '40', '20', '40', '30', '0',
      '10', '25', '20', '44', '30', '0',
      '10', '15', '20', '44', '30', '0',
      '10', '0', '20', '40', '30', '0',
      '0', 'SPLINE', '70', '8', '71', '3', '72', '8', '73', '4',
      '40', '0', '40', '0', '40', '0', '40', '0', '40', '1', '40', '1', '40', '1', '40', '1',
      '10', '0', '20', '40', '30', '0',
      '10', '-4', '20', '25', '30', '0',
      '10', '-4', '20', '15', '30', '0',
      '10', '0', '20', '0', '30', '0',
      // Elliptical inner hole centered at (20, 20), major=6, minor=3
      '0', 'ELLIPSE',
      '10', '20', '20', '20', '30', '0',
      '11', '6', '21', '0', '31', '0',
      '40', '0.5', '41', '0', '42', '6.283185307',
      '0', 'ENDBLK',
      '0', 'ENDSEC',
      '0', 'SECTION', '2', 'ENTITIES',
      '0', 'INSERT', '2', 'KEYCHAIN_BLK', '10', '50', '20', '50', '30', '0', '41', '1', '42', '1', '50', '0',
      '0', 'ENDSEC', '0', 'EOF',
    ].join('\n')

    const parsed = parseDxfContent(splineAndBlockDxf, 'bottom-left')
    expect(parsed.stats.insert).toBe(1)
    expect(parsed.stats.spline).toBe(4)
    expect(parsed.stats.ellipse).toBe(1)
    expect(parsed.stats.unsupported).toBe(0)
    expect(parsed.outerLoops.length).toBe(1)
    expect(parsed.holeLoops.length).toBe(1)

    const params = createDefaultCamParams()
    const cam = generateCamToolpaths(parsed, params)
    expect(cam.hole.passes.length).toBe(4)
    expect(cam.rough.passes.length).toBe(3)
    expect(cam.finish.passes.length).toBe(1)
  })

  it('generates Fanuc/Mastercam Diamond Polish ATC G-code matching production NC structure', () => {
    const sample = SAMPLE_DXF_PRESETS[0]
    const params = createDiamondPolishCamParams()
    const parsed = parseDxfContent(sample.dxfContent, params.originMode)
    const cam = generateCamToolpaths(parsed, params)

    expect(cam.finalDepth).toBeCloseTo(0, 6)
    expect(cam.hole.passes.length).toBe(0)
    expect(cam.rough.passes.length).toBe(1)
    expect(cam.finish.passes.length).toBe(1)
    // 2 XY radial passes each -> 2 contour polylines + 4 lead-in/out segments = 6 preview segments
    expect(cam.rough.previewSegments.filter((s) => s.closed).length).toBe(2)
    expect(cam.finish.previewSegments.filter((s) => s.closed).length).toBe(2)

    const files = generateNcFiles(cam, 'Arianna_Cisneros-010-1f.dxf', parsed, params)
    expect(files.length).toBe(1)
    const nc = files[0].content
    expect(nc).toContain('%')
    expect(nc).toContain('O0000(ARIANNA_CISNEROS-010-1F)')
    expect(nc).toContain('T2 M6')
    expect(nc).toContain('S50000 M3')
    expect(nc).toContain('G43 H2 Z24.')
    expect(nc).toContain('Z10.')
    expect(nc).toContain('G1 Z0. F1000.')
    expect(nc).toContain('F4000.')
    expect(nc).toContain('G2 X')
    expect(nc).toContain('Z6. F8000.')
    expect(nc).toContain('G91 G28 Z0.')
    expect(nc).toContain('M01')
    expect(nc).toContain('T3 M6')
    expect(nc).toContain('M00')
    expect(nc).toContain('G43 H3 Z24.')
    expect(nc).toContain('F2000.')
    expect(nc).toContain('G28 X0. Y0. A0.')
    expect(nc).toContain('M30')
  })

  it('auto-detects enclosing 297x400 material sheet border frame and promotes nested parts to outer contours', () => {
    const nestedSheetDxf = [
      '0', 'SECTION', '2', 'ENTITIES',
      // Outer 297x400 sheet border centered at (0,0)
      '0', 'LWPOLYLINE', '90', '4', '70', '1',
      '10', '-148.5', '20', '-200',
      '10', '148.5', '20', '-200',
      '10', '148.5', '20', '200',
      '10', '-148.5', '20', '200',
      // Part 1 inside sheet (60x40mm)
      '0', 'LWPOLYLINE', '90', '4', '70', '1',
      '10', '-100', '20', '-120',
      '10', '-40', '20', '-120',
      '10', '-40', '20', '-80',
      '10', '-100', '20', '-80',
      // Part 2 inside sheet (60x40mm)
      '0', 'LWPOLYLINE', '90', '4', '70', '1',
      '10', '20', '20', '-120',
      '10', '80', '20', '-120',
      '10', '80', '20', '-80',
      '10', '20', '20', '-80',
      '0', 'ENDSEC', '0', 'EOF',
    ].join('\n')

    const parsed = parseDxfContent(nestedSheetDxf, 'bottom-left', 0.05, 'auto', 8)
    expect(parsed.sheetFrameLoop).not.toBeNull()
    expect(parsed.outerLoops.length).toBe(2)
    expect(parsed.holeLoops.length).toBe(0)
    // Sheet bottom-left (-148.5, -200) shifted to (0, 0) -> Part 1 sits at X=48.5..108.5, Y=80..120
    expect(parsed.outerLoops[0].bbox.minX).toBeCloseTo(48.5, 1)
    expect(parsed.outerLoops[0].bbox.minY).toBeCloseTo(80, 1)
  })

  it('produces zero inward gouge spikes on collinear/nearly-collinear vertices and filters tiny Ø3mm registration dots', () => {
    // Polygon with collinear mid-vertex along bottom edge (previously triggered a 1.63mm inward spike!)
    const polyWithCollinear = [
      { x: 0, y: 0 },
      { x: 25, y: 0.001 },
      { x: 50, y: 0 },
      { x: 50, y: 30 },
      { x: 0, y: 30 },
    ]
    const out = offsetPolygonWithClipper(polyWithCollinear, 1.63)
    expect(out.length).toBe(1)
    // Every vertex along bottom edge must stay <= -1.60 (never spiking inward to y=0!)
    for (const pt of out[0]) {
      if (pt.x > 5 && pt.x < 45 && pt.y < 15) {
        expect(pt.y).toBeLessThan(-1.55)
      }
    }

    // Ø3mm registration dot filtered when minOuterPartSize = 8
    const dxfWithDot = [
      '0', 'SECTION', '2', 'ENTITIES',
      '0', 'CIRCLE', '10', '5', '20', '100', '30', '0', '40', '1.5',
      '0', 'LWPOLYLINE', '90', '4', '70', '1',
      '10', '30', '20', '30', '10', '90', '20', '30', '10', '90', '20', '70', '10', '30', '20', '70',
      '0', 'ENDSEC', '0', 'EOF',
    ].join('\n')
    const parsed = parseDxfContent(dxfWithDot, 'mark-dot', 0.05, 'auto', 8)
    expect(parsed.outerLoops.length).toBe(1)
    expect(parsed.ignoredSmallLoops.length).toBe(1)
    // Mark dot center (5, 100) shifted to (0, 0) => part (30..90, 30..70) becomes (25..85, -70..-30)
    expect(parsed.outerLoops[0].bbox.minX).toBeCloseTo(25, 1)
    expect(parsed.outerLoops[0].bbox.minY).toBeCloseTo(-70, 1)
  })

  it('parses Fanuc/Mastercam G-code with modal G2 I/J arcs, G28 home ignore, and T2/T3 tool summaries', () => {
    const fanucSample = [
      '%',
      'O0000(TEST_FANUC)',
      '( T2 | 3 开粗 | H2 | D2 )',
      '( T3 | 2.8 钻石刀抛光 | H3 | D3 )',
      'N100 G21',
      'N110 G0 G17 G40 G49 G80 G90',
      'N120 T2 M6',
      'N130 G0 G90 G54 X238.081 Y90.913 A0. S50000 M3',
      'N140 G43 H2 Z24.',
      'N150 Z10.',
      'N160 G1 Z0. F1000.',
      'N170 X238.351 Y90.492 F4000.',
      'N180 G2 X238.43 Y90.222 I-.421 J-.27',
      'N190 X238.199 Y89.801 I-.5 J0.',
      'N200 G1 X237.744 Y89.509',
      'N210 Z6. F8000.',
      'N220 G0 Z24.',
      'N230 M5',
      'N240 G91 G28 Z0.',
      'N250 M01',
      'N260 T3 M6',
      'N270 M00',
      'N280 G0 G90 G54 X238.000 Y90.500 A0. S50000 M3',
      'N290 G43 H3 Z24.',
      'N300 G1 Z0. F1000.',
      'N310 X237.500 Y89.500 F2000.',
      'N320 G0 Z24.',
      'N330 G91 G28 Z0.',
      'N340 G28 X0. Y0. A0.',
      'N350 M30',
      '%',
    ].join('\n')

    const parsed = parseGcodeForBackplot(fanucSample, 'test_fanuc.nc')
    expect(parsed.rawLines.length).toBe(31)
    expect(parsed.segments.length).toBeGreaterThan(10)

    // Tool summaries for T2 and T3 with parsed comment labels
    expect(parsed.tools.map((t) => t.toolNumber)).toEqual([2, 3])
    expect(parsed.tools[0].label).toContain('开粗')
    expect(parsed.tools[1].label).toContain('钻石刀抛光')

    // Both G2 lines (explicit N180 and modal continuation N190) must generate arc-cw segments
    const arcSegs = parsed.segments.filter((s) => s.kind === 'arc-cw')
    expect(arcSegs.some((s) => s.lineNumber === 13)).toBe(true) // N180
    expect(arcSegs.some((s) => s.lineNumber === 14)).toBe(true) // N190

    // G28 X0. Y0. must NOT pull bbox down to (0,0)
    expect(parsed.bbox.minX).toBeGreaterThan(237)
    expect(parsed.bbox.minY).toBeGreaterThan(89)
    expect(parsed.bbox.maxX).toBeLessThan(239)
    expect(parsed.bbox.maxY).toBeLessThan(91.5)

    // Line-to-segment index allows jumping directly to executable lines
    expect(parsed.lineToSegIndex[13]).toBeDefined()
    expect(parsed.lineToSegIndex[26]).toBeDefined()
  })

  it('chains connected open paths without repeating edges, breaks cleanly at T-junctions, and minimizes rapid travel', () => {
    // 1. T-junction (3 branches meeting at (10,10)) + 1 overlapping duplicate branch
    const tPaths = [
      { id: 'e1', points: [{ x: 0, y: 10 }, { x: 10, y: 10 }], bbox: computeBoundingBox([{ x: 0, y: 10 }, { x: 10, y: 10 }]), length: 10, layer: 'ENGRAVE', entityCount: 1 },
      { id: 'e2', points: [{ x: 10, y: 10 }, { x: 20, y: 10 }], bbox: computeBoundingBox([{ x: 10, y: 10 }, { x: 20, y: 10 }]), length: 10, layer: 'ENGRAVE', entityCount: 1 },
      { id: 'e3', points: [{ x: 10, y: 10 }, { x: 10, y: 20 }], bbox: computeBoundingBox([{ x: 10, y: 10 }, { x: 10, y: 20 }]), length: 10, layer: 'ENGRAVE', entityCount: 1 },
      // Exact duplicate of e1 in reverse direction — must be deduplicated!
      { id: 'e4-dup', points: [{ x: 10, y: 10 }, { x: 0, y: 10 }], bbox: computeBoundingBox([{ x: 10, y: 10 }, { x: 0, y: 10 }]), length: 10, layer: 'ENGRAVE', entityCount: 1 },
    ]
    const tOpt = chainOpenPathsNonRepeating(tPaths, { x: 0, y: 0 }, 0.08)
    expect(tOpt.dedupedSegments).toBe(1)
    // T-junction has 3 unique edges of length 10 -> total cut length MUST equal 30 (zero backtracking!)
    const totalCutLen = tOpt.chains.reduce((sum, c) => sum + c.length, 0)
    expect(totalCutLen).toBeCloseTo(30, 2)
    // Must split into exactly 2 clean non-repeating strokes (straight 20mm + branch 10mm)
    expect(tOpt.chains.length).toBe(2)

    // 2. Scrambled 6-point TSP optimization reduces rapid travel distance
    const scrambledPts = [
      { id: 'p1', x: 100, y: 100 },
      { id: 'p2', x: 10, y: 10 },
      { id: 'p3', x: 100, y: 10 },
      { id: 'p4', x: 10, y: 100 },
      { id: 'p5', x: 55, y: 10 },
      { id: 'p6', x: 55, y: 100 },
    ]
    const tsp = optimizeItemsMinTime(scrambledPts, (p) => ({ x: p.x, y: p.y }), { x: 0, y: 0 })
    expect(tsp.ordered.length).toBe(6)
    expect(tsp.optimizedRapidMm).toBeLessThan(tsp.unoptimizedRapidMm)
  })

  it('supports custom dynamic operation stack (reordered Point-Drill -> Layer Open-Engrave -> Outer Finish) and backup JSON round-trip', () => {
    const layeredDxf = [
      '0', 'SECTION', '2', 'ENTITIES',
      // Outer 60x40 part on layer CUT
      '0', 'LWPOLYLINE', '8', 'CUT', '90', '4', '70', '1',
      '10', '0', '20', '0', '10', '60', '20', '0', '10', '60', '20', '40', '10', '0', '20', '40',
      // Small Ø2.5mm drill hole on layer DRILL
      '0', 'CIRCLE', '8', 'DRILL', '10', '15', '20', '20', '30', '0', '40', '1.25',
      // Open engraving line on layer ENGRAVE
      '0', 'LINE', '8', 'ENGRAVE', '10', '25', '20', '15', '30', '0', '11', '50', '21', '15', '31', '0',
      '0', 'LINE', '8', 'ENGRAVE', '10', '50', '20', '15', '30', '0', '11', '50', '21', '28', '31', '0',
      '0', 'ENDSEC', '0', 'EOF',
    ].join('\n')

    const parsed = parseDxfContent(layeredDxf, 'bottom-left')
    expect(parsed.layers).toContain('CUT')
    expect(parsed.layers).toContain('DRILL')
    expect(parsed.layers).toContain('ENGRAVE')
    expect(parsed.openPaths.length).toBe(1)

    const tools = createDefaultToolLibrary()
    const drillOp = createOperationTemplate('point-drill', tools.find((t) => t.toolNumber === 5))
    drillOp.selector.layerFilter = 'DRILL'

    const engraveOp = createOperationTemplate('open-engrave', tools.find((t) => t.toolNumber === 6))
    engraveOp.selector.layerFilter = 'ENGRAVE'
    engraveOp.cutDepthOverride = 0.3

    const finishOp = createOperationTemplate('outer-finish', tools.find((t) => t.toolNumber === 3))
    finishOp.selector.layerFilter = 'CUT'

    const params = createDefaultCamParams()
    params.exportMode = 'atc-single'
    params.operations = [drillOp, engraveOp, finishOp]

    const cam = generateCamToolpaths(parsed, params)
    expect(cam.operations.length).toBe(3)
    expect(cam.operations[0].matchedCount).toBe(1) // 1 drill hole
    expect(cam.operations[1].matchedCount).toBe(1) // 1 merged open engraving chain
    expect(cam.operations[2].matchedCount).toBe(1) // 1 outer contour

    const files = generateNcFiles(cam, 'custom_stack.dxf', parsed, params)
    const nc = files[0].content
    // Verify custom tool sequence T5 -> T6 -> T3 and 0.3mm engraving depth
    const idxT5 = nc.indexOf('M06 T5')
    const idxT6 = nc.indexOf('M06 T6')
    const idxT3 = nc.indexOf('M06 T3')
    expect(idxT5).toBeGreaterThan(-1)
    expect(idxT6).toBeGreaterThan(idxT5)
    expect(idxT3).toBeGreaterThan(idxT6)
    expect(nc).toContain('Z-0.300')

    // Verify backup bundle serialization & parsing round-trip (tools + operationPresets + profiles)
    const opPresets = createDefaultOperationPresets()
    const json = serializeBackupBundle(
      tools,
      [{ id: 'p-1', name: '我的方案', description: '测试', updatedAt: 1, params }],
      'p-1',
      opPresets
    )
    const restored = parseBackupBundle(json)
    expect(restored.tools.length).toBe(tools.length)
    expect(restored.operationPresets.length).toBe(opPresets.length)
    expect(restored.customProfiles.length).toBe(1)
    expect(restored.defaultProfileId).toBe('p-1')
  })

  it('generates production 3-op Fanuc NC matching 韩国ron-1-加急.NC (T1 Ø2开孔 + T2 Ø3开粗 + T3 Ø2.8钻石抛光 + M8/M9)', () => {
    const sample = SAMPLE_DXF_PRESETS[0]
    const params = createProduction3OpFanucParams()
    const parsed = parseDxfContent(sample.dxfContent, 'bottom-left')
    const cam = generateCamToolpaths(parsed, params)

    expect(cam.operations.length).toBe(3)
    expect(params.cutDirection).toBe('ccw')
    expect(cam.operations[0].toolNumber).toBe(1)
    expect(cam.operations[0].toolDiameter).toBe(2.0)
    expect(cam.operations[1].toolNumber).toBe(2)
    expect(cam.operations[1].finishAllowance).toBe(0)
    expect(cam.operations[2].toolNumber).toBe(3)
    expect(cam.operations[2].toolDiameter).toBe(2.8)
    // T3 uses 1 XY pass (1 closed contour preview + 2 lead segments)
    expect(cam.operations[2].previewSegments.filter((s) => s.closed).length).toBe(1)

    const files = generateNcFiles(cam, '韩国RON-1-加急.dxf', parsed, params)
    expect(files.length).toBe(1)
    const nc = files[0].content
    expect(nc).toContain('T1 M6')
    expect(nc).toContain('G43 H1 Z24. M8')
    expect(nc).toContain('G1 Z0. F1500.')
    expect(nc).toContain('F3000.')
    expect(nc).toContain('G91 G28 Z0. M9')
    expect(nc).toContain('T2 M6')
    expect(nc).toContain('G43 H2 Z24. M8')
    expect(nc).toContain('F4000.')
    expect(nc).toContain('T3 M6\r\nM00')
    expect(nc).toContain('G43 H3 Z24. M8')
    expect(nc).toContain('F2000.')
    expect(nc).toContain('Z6. F8000.')
  })

  it('compresses circular/curved G1 contours into Fanuc-safe G2/G3 arcs and slashes NC line count', () => {
    // 1. Direct unit check on a 72-segment Ø50 circle
    const pts = discretizeCircle(50, 50, 25, 0.03)
    const rawMoves = [
      { kind: 'plunge' as const, x: pts[0].x, y: pts[0].y, z: 0, feed: 1000 },
      ...pts.slice(1).map((p) => ({ kind: 'cut' as const, x: p.x, y: p.y, z: 0, feed: 4000 })),
      { kind: 'cut' as const, x: pts[0].x, y: pts[0].y, z: 0, feed: 4000 },
    ]
    const fitted = filterAndFitToolMoves(rawMoves, 0.015, true)
    expect(fitted.arcsFitted).toBeGreaterThanOrEqual(2)
    expect(fitted.arcsFitted).toBeLessThanOrEqual(4)
    expect(fitted.segmentsSaved).toBeGreaterThan(pts.length - 8)

    // Verify 3-decimal rounded I/J endpoint radius consistency (zero Fanuc PS0020 alarm)
    for (let i = 1; i < fitted.moves.length; i++) {
      const prev = fitted.moves[i - 1]
      const m = fitted.moves[i]
      if (m.arc) {
        const x0 = Math.round(prev.x * 1000) / 1000
        const y0 = Math.round(prev.y * 1000) / 1000
        const x1 = Math.round(m.x * 1000) / 1000
        const y1 = Math.round(m.y * 1000) / 1000
        const cx = x0 + m.arc.i
        const cy = y0 + m.arc.j
        const r0 = Math.hypot(x0 - cx, y0 - cy)
        const r1 = Math.hypot(x1 - cx, y1 - cy)
        expect(Math.abs(r0 - r1)).toBeLessThanOrEqual(0.0015)
      }
    }

    // 2. End-to-end Fanuc NC line reduction on classic rounded keychain DXF
    const sample = SAMPLE_DXF_PRESETS[0]
    const parsed = parseDxfContent(sample.dxfContent, 'bottom-left')

    const paramsRaw = createProduction3OpFanucParams()
    paramsRaw.pathFilterTolerance = 0
    paramsRaw.arcFitting = false
    const ncRaw = generateNcFiles(generateCamToolpaths(parsed, paramsRaw), 'raw.dxf', parsed, paramsRaw)[0]

    const paramsOpt = createProduction3OpFanucParams()
    paramsOpt.pathFilterTolerance = 0.015
    paramsOpt.arcFitting = true
    const camOpt = generateCamToolpaths(parsed, paramsOpt)
    const ncOpt = generateNcFiles(camOpt, 'opt.dxf', parsed, paramsOpt)[0]

    expect(camOpt.optimizationStats.linesReduced).toBeGreaterThan(20)
    expect(ncOpt.lineCount).toBeLessThan(ncRaw.lineCount)
    // Backplot verifies fitted G2/G3 NC preserves identical bounding box
    const bpRaw = parseGcodeForBackplot(ncRaw.content)
    const bpOpt = parseGcodeForBackplot(ncOpt.content)
    expect(bpOpt.bbox.width).toBeCloseTo(bpRaw.bbox.width, 1)
    expect(bpOpt.bbox.height).toBeCloseTo(bpRaw.bbox.height, 1)

    // 3. Regression test: rounded rectangle with long 72mm straight edge + R3mm corner fillets
    //    must NEVER bow the straight edge into a giant arc!
    const rectPts = [
      ...discretizeArc(3, 3, 3, Math.PI, Math.PI * 1.5, true, 0.02, true),
      ...discretizeArc(75, 3, 3, -Math.PI * 0.5, 0, true, 0.02, true),
      ...discretizeArc(75, 47, 3, 0, Math.PI * 0.5, true, 0.02, true),
      ...discretizeArc(3, 47, 3, Math.PI * 0.5, Math.PI, true, 0.02, true),
    ]
    const rectMoves = [
      { kind: 'plunge' as const, x: rectPts[0].x, y: rectPts[0].y, z: 0, feed: 1000 },
      ...rectPts.slice(1).map((p) => ({ kind: 'cut' as const, x: p.x, y: p.y, z: 0, feed: 4000 })),
      { kind: 'cut' as const, x: rectPts[0].x, y: rectPts[0].y, z: 0, feed: 4000 },
    ]
    const rectFit = filterAndFitToolMoves(rectMoves, 0.015, true)
    // Corner fillets should fit into arcs, while every move spanning X=3..75 along Y=0 must be linear G1 (no arc!)
    expect(rectFit.arcsFitted).toBeGreaterThanOrEqual(3)
    const bowedBottomArc = rectFit.moves.find(
      (m, i) => i > 0 && m.arc && Math.hypot(m.x - rectFit.moves[i - 1].x, m.y - rectFit.moves[i - 1].y) > 10
    )
    expect(bowedBottomArc).toBeUndefined()
  })
})

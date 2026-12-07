export interface Point2D {
  x: number
  y: number
}

export interface BoundingBox {
  minX: number
  minY: number
  maxX: number
  maxY: number
  width: number
  height: number
}

export type OriginMode = 'bottom-left' | 'center' | 'mark-dot' | 'original'

export type FrameMode = 'auto' | 'keep'

export type ZZeroMode = 'top' | 'bottom'

export type CutDirection = 'cw' | 'ccw'

export type PostProcessorDialect = 'ncstudio' | 'fanuc-mcam'

export type PathOptimizationMode = 'min-time' | 'mastercam-serpentine'

export type ContourRole = 'outer' | 'hole'

/** Rotation-invariant geometric shape classification for closed contours */
export type ContourShape = 'circle' | 'slot' | 'other'

export type GeometryShapeFilter = 'all' | ContourShape

export interface ContourLoop {
  id: string
  /** Closed polygon vertices (first point is NOT duplicated at the end) */
  points: Point2D[]
  /** Positive area in mm^2 */
  area: number
  /** Signed shoelace area (> 0 means CCW in standard CNC +Y-up coordinates) */
  signedArea: number
  bbox: BoundingBox
  role: ContourRole
  /** Auto-classified rotation-invariant geometric shape (circle / slot / other) */
  shape?: ContourShape
  /** True oriented bounding box short side in mm (e.g. slot width regardless of rotation) */
  obbShort?: number
  /** True oriented bounding box long side in mm (e.g. slot length regardless of rotation) */
  obbLong?: number
  /** Nesting depth: 0 = outermost, 1 = hole inside outer, etc. */
  depth: number
  /** Optional parent loop id */
  parentId: string | null
  /** Source DXF layer name (defaults to '0') */
  layer: string
}

export interface OpenPathItem {
  id: string
  /** Open polyline points (at least 2 points) */
  points: Point2D[]
  bbox: BoundingBox
  /** Polyline arc length in mm */
  length: number
  /** Source DXF layer name (defaults to '0') */
  layer: string
  /** Number of raw DXF entities merged into this chain */
  entityCount: number
}

export interface DxfEntityStats {
  total: number
  circle: number
  lwpolyline: number
  polyline: number
  line: number
  arc: number
  spline: number
  ellipse: number
  insert: number
  unsupported: number
  unsupportedTypes: Record<string, number>
  filteredOpen: number
}

export interface ParsedDxfResult {
  loops: ContourLoop[]
  outerLoops: ContourLoop[]
  holeLoops: ContourLoop[]
  /** Preserved non-closed polylines / engraving strokes for open-path operations */
  openPaths: OpenPathItem[]
  /** Unique DXF layer names discovered in this drawing */
  layers: string[]
  /** Optional auto-detected material sheet border frame (excluded from cutting) */
  sheetFrameLoop: ContourLoop | null
  /** Optional small registration/alignment dots filtered out by minOuterPartSize */
  ignoredSmallLoops: ContourLoop[]
  originalBBox: BoundingBox
  normalizedBBox: BoundingBox
  offsetApplied: Point2D
  originMode: OriginMode
  stats: DxfEntityStats
  warnings: string[]
}

// ============================================================================
// Tool Library & Dynamic Multi-Operation Configuration
// ============================================================================

export type ToolType = 'endmill' | 'drill' | 'diamond' | 'vbit' | 'chamfer'

/** Contour milling type bound to the tool (2D, 2D chamfer, or ramp) */
export type MillingType = '2d' | 'chamfer' | 'ramp'

/** Ramp entry method when millingType === 'ramp' */
export type RampMethod = 'angle' | 'depth' | 'plunge'

/** Mastercam Depth Cuts order: finish all Z layers per contour vs one Z layer across all contours */
export type DepthCutOrder = 'by-contour' | 'by-depth'

/** Mastercam Depth Cuts direction/step mode: even step-down vs exact step-by-value */
export type DepthCutDirection = 'step-down' | 'step-by-value'

/** Mastercam Multi Passes (径向分层切削) ordering */
export type MultiPassOrder = 'by-contour' | 'by-pass'

/** Mastercam Multi Passes roughing cut direction */
export type MultiRoughDirection = 'one-way' | 'zig-zag'

/** Mastercam Multi Passes finish depth strategy */
export type MultiFinishDepthMode = 'all-depths' | 'final-depth' | 'by-rough-depth'

/** Sub-rule when multiFinishDepthMode === 'by-rough-depth' (依照粗车轴向分层切削定义) */
export type MultiRoughDepthRule = 'every-n-cuts' | 'finish-per-depth'

/** Mastercam cutter compensation type:
 * - computer: CAM offsets XY tool center, no G41/G42 in NC (default, matches 韩国ron-1-加急.NC)
 * - control: raw geometry XY + G41/G42 D.. & G40 in NC (CNC applies full tool radius from D table)
 * - wear: CAM offsets XY tool center + G41/G42 D.. & G40 in NC (CNC applies fine wear offset from D table)
 * - off: centerline cutting on raw geometry, no G41/G42
 */
export type CompensationType = 'computer' | 'control' | 'wear' | 'off'

/** Cutter compensation side (left = G41, right = G42, off = centerline) */
export type CompensationDirection = 'left' | 'right' | 'off'

/** Spindle rotation direction (cw = M3 forward, ccw = M4 reverse) */
export type SpindleDirection = 'cw' | 'ccw'

export interface ToolDefinition {
  id: string
  /** CNC tool register number (machine magazine slot 1, 2, 3...) */
  toolNumber: number
  name: string
  type: ToolType
  /** Cutter diameter in mm */
  diameter: number
  /** Bound machining purpose for this tool (each tool has a fixed job) */
  defaultKind?: OperationKind
  /** Contour milling mode: 2D, 2D chamfer, or ramp */
  millingType?: MillingType
  /** 2D chamfer width in mm (used when millingType === 'chamfer') */
  chamferWidth?: number
  /** 2D chamfer bottom tip offset in mm (used when millingType === 'chamfer') */
  chamferBottomOffset?: number
  /** Ramp strategy: angle, depth, or vertical plunge (used when millingType === 'ramp') */
  rampMethod?: RampMethod
  /** Ramp angle in degrees (used when rampMethod === 'angle') */
  rampAngle?: number
  /** Ramp depth per pass in mm (used when rampMethod === 'depth' or 'plunge') */
  rampDepth?: number
  /** Mastercam Depth Cuts (轴向分层切削) master toggle */
  depthCutsEnabled?: boolean
  /** Max rough Z step-down per pass in mm */
  depthMaxRoughStep?: number
  /** Number of Z finish cuts */
  depthFinishCount?: number
  /** Z finish cut step in mm */
  depthFinishStep?: number
  /** Depth cut order: by-contour (依照外形) or by-depth (依照深度) */
  depthCutOrder?: DepthCutOrder
  /** Keep tool down between Z layers (true = 不提刀, false = 提刀) */
  depthKeepToolDown?: boolean
  /** Depth cut direction/mode: step-down (下切) or step-by-value (步进量) */
  depthCutDirection?: DepthCutDirection
  /** Mastercam cutter compensation type: computer, control, wear, or off */
  compensationType?: CompensationType
  /** Cutter compensation side: left, right, or off (centerline) */
  compensationDirection?: CompensationDirection
  /** Spindle rotation direction: cw (M3) or ccw (M4) */
  spindleDirection?: SpindleDirection
  /** Default spindle speed RPM */
  defaultSpindleSpeed: number
  /** Default XY cutting feed rate mm/min */
  defaultFeedRate: number
  /** Default Z plunge feed rate mm/min */
  defaultPlungeRate: number
  /** Bound default step-down per Z pass in mm */
  defaultStepDown?: number
  /** Bound optional fixed cut/chamfer depth in mm (null = full through-cut) */
  defaultCutDepthOverride?: number | null
  /** Bound radial stock-to-leave in mm */
  defaultFinishAllowance?: number
  /** Bound radial XY multi-pass count (legacy shortcut) */
  defaultXyPasses?: number
  /** Bound radial XY step-over in mm (legacy shortcut) */
  defaultXyStepOver?: number
  /** Mastercam Multi Passes (径向分层切削) master toggle */
  multiPassesEnabled?: boolean
  /** Rough pass count */
  multiRoughCount?: number
  /** Rough pass spacing in mm */
  multiRoughSpacing?: number
  /** Finish pass count */
  multiFinishCount?: number
  /** Finish pass spacing in mm */
  multiFinishSpacing?: number
  /** Spring pass count (zero-offset cleanup passes) */
  multiSpringPasses?: number
  /** Apply spring passes to all finish passes */
  multiApplyAllFinish?: boolean
  /** Finish pass depth mode: all-depths (所有深度), final-depth (最终深度), or by-rough-depth (依照粗车轴向分层切削定义) */
  multiFinishDepthMode?: MultiFinishDepthMode
  /** Rule when multiFinishDepthMode === 'by-rough-depth': every-n-cuts (每层切削次数) vs finish-per-depth (每层精修次数) */
  multiRoughDepthRule?: MultiRoughDepthRule
  /** Every N rough Z cuts run finish passes (used when multiRoughDepthRule === 'every-n-cuts') */
  multiRoughDepthInterval?: number
  /** Finish pass count per rough Z cut (used when multiRoughDepthRule === 'finish-per-depth') */
  multiRoughDepthFinishCount?: number
  /** Multi pass order: by-contour (依照外形) or by-pass (依据路径) */
  multiPassOrder?: MultiPassOrder
  /** Rough cut direction: one-way (单向) or zig-zag (双向) */
  multiRoughDirection?: MultiRoughDirection
  /** Keep tool down between radial passes (不提刀) */
  multiKeepToolDown?: boolean
  /** Bound tangent arc lead-in/out radius in mm */
  defaultLeadRadius?: number
  /** Bound lead-in/out straight line length in mm (0 = arc only) */
  defaultLeadLineLength?: number
  /** Bound lead-in/out arc sweep angle in degrees (default 90°) */
  defaultLeadArcSweep?: number
  /** Bound closed-contour lead-out overlap distance in mm (default 0) */
  defaultLeadOverlap?: number
  /** Emit M7 (Mist / air-blast ON) before cutting */
  defaultCoolantM7?: boolean
  /** Emit M8 (Flood / water coolant ON) before cutting */
  defaultCoolantM8?: boolean
  /** Emit M9 (Coolant OFF) after cutting */
  defaultCoolantM9?: boolean
  /** Insert M00 pause right after switching to this tool */
  defaultPauseBefore?: boolean
  /** Bound geometry auto-selection rule */
  defaultSelector?: GeometrySelector
  /** Display color for toolpaths in canvas & backplot */
  color: string
  notes?: string
}

export type OperationKind =
  | 'point-drill'
  | 'hole-mill'
  | 'outer-rough'
  | 'outer-finish'
  | 'inner-contour'
  | 'open-engrave'

export type GeometrySource = 'auto' | 'outer' | 'holes' | 'open' | 'all-closed'

export interface GeometrySelector {
  /** 'auto' matches the natural geometry type for the operation kind */
  source: GeometrySource
  /** Optional geometric shape filter: 'all' (default), 'circle' (圆孔), 'slot' (长条卡槽), 'other' (异形内腔) */
  shapeFilter?: GeometryShapeFilter
  /** Optional comma-separated DXF layer names/keywords (empty = all layers) */
  layerFilter: string
  /** Optional minimum feature size/diameter in mm (0 = no lower limit) */
  minSize: number
  /** Optional maximum feature size/diameter in mm (0 = no upper limit) */
  maxSize: number
}

export interface CamOperationConfig {
  id: string
  name: string
  enabled: boolean
  kind: OperationKind
  /** Optional reference to a configurable MachiningMethodOption in the user's method dropdown */
  methodId?: string
  /** Contour milling type: 2D, 2D chamfer, or ramp */
  millingType?: MillingType
  /** 2D chamfer width in mm */
  chamferWidth?: number
  /** 2D chamfer bottom tip offset in mm */
  chamferBottomOffset?: number
  /** Ramp method: angle, depth, or plunge */
  rampMethod?: RampMethod
  /** Ramp angle in degrees */
  rampAngle?: number
  /** Ramp depth in mm */
  rampDepth?: number
  /** Mastercam Depth Cuts (轴向分层切削) master toggle */
  depthCutsEnabled?: boolean
  /** Max rough Z step-down in mm */
  depthMaxRoughStep?: number
  /** Finish Z cut count */
  depthFinishCount?: number
  /** Finish Z cut step in mm */
  depthFinishStep?: number
  /** Depth cut order: by-contour or by-depth */
  depthCutOrder?: DepthCutOrder
  /** Keep tool down between Z cuts (true = 不提刀, false = 提刀) */
  depthKeepToolDown?: boolean
  /** Depth cut direction: step-down (下切) or step-by-value (步进量) */
  depthCutDirection?: DepthCutDirection
  /** Mastercam cutter compensation type: computer, control, wear, or off */
  compensationType?: CompensationType
  /** Cutter compensation side: left, right, or off */
  compensationDirection?: CompensationDirection
  /** Spindle rotation direction: cw (M3) or ccw (M4) */
  spindleDirection?: SpindleDirection
  /** Reference to a tool in the user's Tool Library */
  toolId: string
  /** Concrete tool parameters (populated from tool library, overridable per op) */
  toolNumber: number
  toolDiameter: number
  spindleSpeed: number
  feedRate: number
  plungeRate: number
  /** Radial stock-to-leave in mm (0 for finish / drill / open-engrave) */
  finishAllowance: number
  /** Step-down per Z pass in mm */
  stepDown: number
  /** Optional fixed cut depth in mm (null = full through-cut from material thickness) */
  cutDepthOverride: number | null
  /** Number of radial XY multi-passes (legacy shortcut) */
  xyPasses: number
  /** Radial step-over between XY multi-passes in mm (legacy shortcut) */
  xyStepOver: number
  /** Mastercam Multi Passes (径向分层切削) master toggle */
  multiPassesEnabled?: boolean
  multiRoughCount?: number
  multiRoughSpacing?: number
  multiFinishCount?: number
  multiFinishSpacing?: number
  multiSpringPasses?: number
  multiApplyAllFinish?: boolean
  multiFinishDepthMode?: MultiFinishDepthMode
  multiRoughDepthRule?: MultiRoughDepthRule
  multiRoughDepthInterval?: number
  multiRoughDepthFinishCount?: number
  multiPassOrder?: MultiPassOrder
  multiRoughDirection?: MultiRoughDirection
  multiKeepToolDown?: boolean
  /** Tangent arc lead-in / lead-out radius in mm (0 = disabled) */
  leadRadius: number
  /** Lead-in / lead-out straight line length in mm (defaults to leadRadius when undefined) */
  leadLineLength?: number
  /** Lead-in / lead-out arc sweep angle in degrees (default 90°) */
  leadArcSweep?: number
  /** Closed-contour overlap distance past start point before lead-out in mm (default 0) */
  leadOverlap?: number
  /** Whether holding tabs apply to this operation */
  useTabs: boolean
  /** Cut direction override ('inherit' uses global params.cutDirection) */
  cutDirection: 'inherit' | CutDirection
  /** Insert M00 pause right after switching to this tool in Fanuc ATC mode */
  pauseBefore: boolean
  /** Legacy unified coolant flag (retained for backward compatibility) */
  coolant?: boolean
  /** Emit M7 (Mist / air-blast ON) when starting this operation */
  coolantM7?: boolean
  /** Emit M8 (Flood / water coolant ON) when starting this operation */
  coolantM8?: boolean
  /** Emit M9 (Coolant OFF) when ending this operation */
  coolantM9?: boolean
  /** Display color on 2D canvas */
  color: string
  /** Automatic geometry matching rules (zero-click Mastercam workflow) */
  selector: GeometrySelector
}

/** Reusable configurable operation template shown in the "+ 加刀序" library menu */
export interface OperationPresetDefinition extends CamOperationConfig {
  notes?: string
}

/** Configurable "加工方式" dropdown option mapped onto one of the 6 core CAM engine strategies */
export interface MachiningMethodOption {
  id: string
  /** Display text shown in the "加工方式" dropdown */
  label: string
  /** Short badge text shown in compact lists */
  shortLabel: string
  /** Underlying CAM engine cutting strategy */
  baseKind: OperationKind
  /** Whether this option is visible in the dropdown */
  enabled: boolean
  notes?: string
}

export interface MaterialParams {
  /** Z=0 reference: 'top' (top of sheet) or 'bottom' (spoilboard/table surface) */
  zZeroMode: ZZeroMode
  /** Acrylic sheet thickness in mm (default 3.0) */
  thickness: number
  /** Safe retract height Z in mm (default 5.0 / 24.0 for Fanuc) */
  safeHeight: number
  /** Rapid approach clearance height before plunging (e.g. 10.0 mm in Fanuc mode) */
  approachHeight: number
  /** Fast G1 feed retract height right after cutting (e.g. 6.0 mm @ F8000 in Fanuc mode) */
  retractHeight: number
  /** Cut-through allowance in mm (default 0.2 for top-zero, 0.0 for bottom-zero) */
  throughCutAllowance: number
}

export interface HoleOpParams {
  enabled: boolean
  /** Tool diameter in mm (default 1.5) */
  toolDiameter: number
  /** Step-down per Z pass in mm (default 1.0) */
  stepDown: number
  /** Spindle speed RPM (default 18000) */
  spindleSpeed: number
  /** XY cutting feed rate mm/min (default 1000) */
  feedRate: number
  /** Z plunge feed rate mm/min (default 350) */
  plungeRate: number
}

export interface RoughOpParams {
  enabled: boolean
  /** Tool diameter in mm (default 3.0) */
  toolDiameter: number
  /** Radial stock-to-leave for finishing in mm (default 0.15 / 0.03 for diamond polish) */
  finishAllowance: number
  /** Step-down per Z pass in mm (default 1.5; >= thickness for single Z pass) */
  stepDown: number
  /** Number of radial XY multi-passes per contour (default 1; 2 for Mastercam roughing) */
  xyPasses: number
  /** Radial step-over between XY multi-passes in mm (default 0.10) */
  xyStepOver: number
  /** Arc lead-in / lead-out radius in mm (0 = disabled, 0.5 for Fanuc roughing) */
  leadRadius: number
  /** Spindle speed RPM (default 18000 / 50000) */
  spindleSpeed: number
  /** XY cutting feed rate mm/min (default 1800 / 4000) */
  feedRate: number
  /** Z plunge feed rate mm/min (default 450 / 1000) */
  plungeRate: number
}

export interface FinishOpParams {
  enabled: boolean
  /** Tool diameter in mm (default 3.0 / 2.8 for diamond polisher) */
  toolDiameter: number
  /** Fixed 0 mm side allowance for finish pass */
  finishAllowance: 0
  /** Number of radial XY multi-passes (default 1; 2 for diamond polish 0.10mm pre-sweep) */
  xyPasses: number
  /** Radial step-over between XY multi-passes in mm (default 0.10) */
  xyStepOver: number
  /** Arc lead-in / lead-out radius in mm (default 2.0 / 0.3 for diamond polish) */
  leadRadius: number
  /** Spindle speed RPM (default 20000 / 50000) */
  spindleSpeed: number
  /** XY cutting feed rate mm/min (default 1500 / 2000) */
  feedRate: number
  /** Z plunge feed rate mm/min (default 400 / 1000) */
  plungeRate: number
}

export interface TabParams {
  /** Enable holding tabs (default true) */
  enabled: boolean
  /** Number of tabs per outer contour (default 2) */
  count: number
  /** Physical tab width in mm (default 1.5) */
  width: number
  /** Tab height measured from bottom of acrylic sheet in mm (default 0.5) */
  height: number
}

export type ExportMode = 'manual-zip' | 'atc-single'

export interface CamParams {
  originMode: OriginMode
  /** 'auto' ignores enclosing material sheet border frame and promotes nested parts to outer contours */
  frameMode: FrameMode
  /** Ignore tiny top-level outer loops smaller than this size in mm (e.g. 8mm skips Ø3mm UV registration dots) */
  minOuterPartSize: number
  cutDirection: CutDirection
  postDialect: PostProcessorDialect
  /** Insert M00 program pause after tool change in Fanuc ATC mode */
  pauseOnToolChange: boolean
  /** Emit M8 coolant/air-blast ON with G43 H and M9 OFF with G28 Z0. in Fanuc mode */
  coolantM8: boolean
  /** Toolpath ordering & connection optimization strategy */
  pathOptimization: PathOptimizationMode
  /** Mastercam-style chord/line filter tolerance in mm (0 = disabled, default 0.015mm) */
  pathFilterTolerance: number
  /** Compress curved G1 contour runs into true G2/G3 circular arcs to reduce NC line count */
  arcFitting: boolean
  material: MaterialParams
  /** Ordered, editable dynamic operation stack (Mastercam-style queue) */
  operations: CamOperationConfig[]
  /** Legacy 3-stage views retained for backward compatibility */
  hole: HoleOpParams
  rough: RoughOpParams
  finish: FinishOpParams
  tabs: TabParams
  exportMode: ExportMode
}

export interface CamProcessProfile {
  id: string
  name: string
  description: string
  builtIn?: boolean
  updatedAt: number
  params: CamParams
}

export function createDefaultToolLibrary(): ToolDefinition[] {
  const autoSel: GeometrySelector = { source: 'auto', layerFilter: '', minSize: 0, maxSize: 0 }
  return [
    // 刀位 1：开孔 / 倒角 / 宝石切开粗常用刀位
    {
      id: 'tool-t1-endmill-20',
      toolNumber: 1,
      name: '2mm开孔',
      type: 'endmill',
      diameter: 2.0,
      defaultKind: 'hole-mill',
      millingType: '2d',
      compensationDirection: 'left',
      spindleDirection: 'cw',
      defaultSpindleSpeed: 50000,
      defaultFeedRate: 3000,
      defaultPlungeRate: 1500,
      defaultStepDown: 5.0,
      defaultCutDepthOverride: null,
      defaultFinishAllowance: 0,
      defaultXyPasses: 1,
      defaultXyStepOver: 0.1,
      defaultLeadRadius: 0,
      defaultCoolantM8: true,
      defaultCoolantM9: true,
      defaultPauseBefore: false,
      defaultSelector: { ...autoSel },
      color: '#ef4444',
      notes: '立牌底座卡槽、常规内孔（1 号刀位，2D 左补正一刀切穿）',
    },
    {
      id: 'tool-t1-hole-19',
      toolNumber: 1,
      name: '1.9mm开孔',
      type: 'endmill',
      diameter: 1.9,
      defaultKind: 'hole-mill',
      millingType: 'ramp',
      rampMethod: 'depth',
      rampDepth: 2.0,
      compensationDirection: 'left',
      spindleDirection: 'cw',
      defaultSpindleSpeed: 50000,
      defaultFeedRate: 2000,
      defaultPlungeRate: 1000,
      defaultStepDown: 5.0,
      defaultCutDepthOverride: null,
      defaultFinishAllowance: 0,
      defaultXyPasses: 1,
      defaultXyStepOver: 0.1,
      defaultLeadRadius: 0,
      defaultCoolantM8: true,
      defaultCoolantM9: true,
      defaultPauseBefore: false,
      defaultSelector: { ...autoSel },
      color: '#f87171',
      notes: '细孔/紧配插槽开孔（1 号刀位，2mm/圈螺旋斜插清底）',
    },
    {
      id: 'tool-t1-hole-28',
      toolNumber: 1,
      name: '2.8mm开孔',
      type: 'endmill',
      diameter: 2.8,
      defaultKind: 'hole-mill',
      millingType: 'ramp',
      rampMethod: 'depth',
      rampDepth: 2.0,
      compensationDirection: 'left',
      spindleDirection: 'cw',
      defaultSpindleSpeed: 50000,
      defaultFeedRate: 2000,
      defaultPlungeRate: 1000,
      defaultStepDown: 5.0,
      defaultCutDepthOverride: null,
      defaultFinishAllowance: 0,
      defaultXyPasses: 1,
      defaultXyStepOver: 0.1,
      defaultLeadRadius: 0,
      defaultCoolantM8: true,
      defaultCoolantM9: true,
      defaultPauseBefore: false,
      defaultSelector: { ...autoSel },
      color: '#fb7185',
      notes: '大卡槽/2.8mm开孔（1 号刀位，2mm/圈螺旋斜插清底）',
    },
    {
      id: 'tool-t1-chamfer-45',
      toolNumber: 1,
      name: '45° 倒角刀',
      type: 'chamfer',
      diameter: 4.0,
      defaultKind: 'outer-finish',
      millingType: 'chamfer',
      chamferWidth: 0.5,
      chamferBottomOffset: 0.5,
      compensationDirection: 'left',
      spindleDirection: 'cw',
      defaultSpindleSpeed: 30000,
      defaultFeedRate: 2500,
      defaultPlungeRate: 1000,
      defaultStepDown: 1.0,
      defaultCutDepthOverride: 0.5,
      defaultFinishAllowance: 0,
      defaultXyPasses: 1,
      defaultXyStepOver: 0.1,
      defaultLeadRadius: 0.3,
      defaultCoolantM8: true,
      defaultCoolantM9: true,
      defaultPauseBefore: false,
      defaultSelector: { ...autoSel, source: 'outer' },
      color: '#f97316',
      notes: '4.0-45° 倒角/斜边加工（1 号刀位，默认倒角深 0.5mm）',
    },
    {
      id: 'tool-t1-gem-13',
      toolNumber: 1,
      name: '宝石切13mm开粗',
      type: 'chamfer',
      diameter: 13.0,
      defaultKind: 'outer-rough',
      millingType: 'chamfer',
      chamferWidth: 1.0,
      chamferBottomOffset: 0.5,
      compensationDirection: 'left',
      spindleDirection: 'cw',
      defaultSpindleSpeed: 24000,
      defaultFeedRate: 2500,
      defaultPlungeRate: 800,
      defaultStepDown: 2.0,
      defaultCutDepthOverride: null,
      defaultFinishAllowance: 0.05,
      defaultXyPasses: 1,
      defaultXyStepOver: 0.1,
      defaultLeadRadius: 0.5,
      defaultCoolantM8: true,
      defaultCoolantM9: true,
      defaultPauseBefore: false,
      defaultSelector: { ...autoSel, source: 'outer' },
      color: '#eab308',
      notes: '13.0-60° 宝石切斜边开粗（1 号刀位）',
    },
    // 刀位 2：外轮廓开粗 / 常规精修常用刀位
    {
      id: 'tool-t2-endmill-30',
      toolNumber: 2,
      name: '3mm开粗',
      type: 'endmill',
      diameter: 3.0,
      defaultKind: 'outer-rough',
      millingType: '2d',
      compensationDirection: 'left',
      spindleDirection: 'cw',
      defaultSpindleSpeed: 50000,
      defaultFeedRate: 4000,
      defaultPlungeRate: 1000,
      defaultStepDown: 5.0,
      defaultCutDepthOverride: null,
      defaultFinishAllowance: 0.03,
      defaultXyPasses: 2,
      defaultXyStepOver: 0.1,
      multiPassesEnabled: true,
      multiRoughCount: 2,
      multiRoughSpacing: 0.1,
      multiFinishCount: 0,
      multiFinishSpacing: 0.5,
      multiSpringPasses: 0,
      multiApplyAllFinish: true,
      multiFinishDepthMode: 'all-depths',
      multiPassOrder: 'by-contour',
      multiRoughDirection: 'one-way',
      multiKeepToolDown: true,
      defaultLeadRadius: 0.5,
      defaultCoolantM8: true,
      defaultCoolantM9: true,
      defaultPauseBefore: false,
      defaultSelector: { ...autoSel },
      color: '#2563eb',
      notes: '外轮廓 2 刀开粗（2 号刀位，2D 左补正，留余量 0.03mm）',
    },
    {
      id: 'tool-t2-rough-40',
      toolNumber: 2,
      name: '4mm开粗',
      type: 'endmill',
      diameter: 4.0,
      defaultKind: 'outer-rough',
      millingType: '2d',
      compensationDirection: 'left',
      spindleDirection: 'cw',
      defaultSpindleSpeed: 40000,
      defaultFeedRate: 4000,
      defaultPlungeRate: 1000,
      defaultStepDown: 5.0,
      defaultCutDepthOverride: null,
      defaultFinishAllowance: 0.05,
      defaultXyPasses: 2,
      defaultXyStepOver: 0.1,
      defaultLeadRadius: 0.5,
      defaultCoolantM8: true,
      defaultCoolantM9: true,
      defaultPauseBefore: false,
      defaultSelector: { ...autoSel },
      color: '#3b82f6',
      notes: '厚板外轮廓开粗（2 号刀位）',
    },
    {
      id: 'tool-t2-finish-40',
      toolNumber: 2,
      name: '4mm精修',
      type: 'endmill',
      diameter: 4.0,
      defaultKind: 'outer-finish',
      millingType: '2d',
      compensationDirection: 'left',
      spindleDirection: 'cw',
      defaultSpindleSpeed: 40000,
      defaultFeedRate: 2500,
      defaultPlungeRate: 1000,
      defaultStepDown: 5.0,
      defaultCutDepthOverride: null,
      defaultFinishAllowance: 0,
      defaultXyPasses: 1,
      defaultXyStepOver: 0.1,
      defaultLeadRadius: 0.3,
      defaultCoolantM8: true,
      defaultCoolantM9: true,
      defaultPauseBefore: false,
      defaultSelector: { ...autoSel },
      color: '#0ea5e9',
      notes: '4mm 铣刀精修光边（2 号刀位）',
    },
    {
      id: 'tool-t2-rough-60',
      toolNumber: 2,
      name: '6mm开粗',
      type: 'endmill',
      diameter: 6.0,
      defaultKind: 'outer-rough',
      millingType: '2d',
      compensationDirection: 'left',
      spindleDirection: 'cw',
      defaultSpindleSpeed: 30000,
      defaultFeedRate: 4000,
      defaultPlungeRate: 1000,
      defaultStepDown: 5.0,
      defaultCutDepthOverride: null,
      defaultFinishAllowance: 0.05,
      defaultXyPasses: 2,
      defaultXyStepOver: 0.15,
      defaultLeadRadius: 0.5,
      defaultCoolantM8: true,
      defaultCoolantM9: true,
      defaultPauseBefore: false,
      defaultSelector: { ...autoSel },
      color: '#1d4ed8',
      notes: '大尺寸厚亚克力开粗（2 号刀位）',
    },
    // 刀位 3：钻石镜面抛光
    {
      id: 'tool-t3-diamond-28',
      toolNumber: 3,
      name: '2.8mm钻石精修',
      type: 'diamond',
      diameter: 2.8,
      defaultKind: 'outer-finish',
      millingType: '2d',
      compensationDirection: 'left',
      spindleDirection: 'cw',
      defaultSpindleSpeed: 50000,
      defaultFeedRate: 2000,
      defaultPlungeRate: 1000,
      defaultStepDown: 5.0,
      defaultCutDepthOverride: null,
      defaultFinishAllowance: 0,
      defaultXyPasses: 1,
      defaultXyStepOver: 0.1,
      defaultLeadRadius: 0.3,
      defaultCoolantM8: true,
      defaultCoolantM9: true,
      defaultPauseBefore: true,
      defaultSelector: { ...autoSel },
      color: '#16a34a',
      notes: '亚克力高光镜面精修抛光（3 号刀位，换刀 M00 暂停）',
    },
    // 刀位 4：钻石圆弧刀
    {
      id: 'tool-t4-diamond-arc-20',
      toolNumber: 4,
      name: '2mm钻石圆弧刀',
      type: 'diamond',
      diameter: 2.0,
      defaultKind: 'outer-finish',
      millingType: '2d',
      compensationDirection: 'left',
      spindleDirection: 'cw',
      defaultSpindleSpeed: 50000,
      defaultFeedRate: 2000,
      defaultPlungeRate: 1000,
      defaultStepDown: 5.0,
      defaultCutDepthOverride: 2.2,
      defaultFinishAllowance: 0,
      defaultXyPasses: 2,
      defaultXyStepOver: 0.1,
      multiPassesEnabled: true,
      multiRoughCount: 2,
      multiRoughSpacing: 0.1,
      multiFinishCount: 0,
      multiFinishSpacing: 0.5,
      multiSpringPasses: 0,
      multiApplyAllFinish: true,
      multiFinishDepthMode: 'all-depths',
      multiPassOrder: 'by-contour',
      multiRoughDirection: 'one-way',
      multiKeepToolDown: true,
      defaultLeadRadius: 0.3,
      defaultLeadLineLength: 0.3,
      defaultCoolantM8: true,
      defaultCoolantM9: true,
      defaultPauseBefore: false,
      defaultSelector: { ...autoSel },
      color: '#10b981',
      notes: '2mm 钻石圆弧刀（4 号刀位，4mm板默认切深2.2→Z1.8，2刀×0.1mm不提刀）',
    },
    // 刀位 5：宝石切 2mm 开孔
    {
      id: 'tool-t5-gem-hole-20',
      toolNumber: 5,
      name: '宝石切2mm开孔',
      type: 'drill',
      diameter: 2.0,
      defaultKind: 'hole-mill',
      millingType: '2d',
      compensationDirection: 'left',
      spindleDirection: 'cw',
      defaultSpindleSpeed: 50000,
      defaultFeedRate: 2500,
      defaultPlungeRate: 1200,
      defaultStepDown: 5.0,
      defaultCutDepthOverride: null,
      defaultFinishAllowance: 0,
      defaultXyPasses: 1,
      defaultXyStepOver: 0.1,
      defaultLeadRadius: 0,
      defaultCoolantM8: true,
      defaultCoolantM9: true,
      defaultPauseBefore: false,
      defaultSelector: { ...autoSel },
      color: '#a855f7',
      notes: '宝石切工艺 2mm 开孔（5 号刀位）',
    },
    // 刀位 6：宝石切 4mm 孔
    {
      id: 'tool-t6-gem-hole-40',
      toolNumber: 6,
      name: '宝石切4mm孔',
      type: 'vbit',
      diameter: 4.0,
      defaultKind: 'hole-mill',
      millingType: 'chamfer',
      compensationDirection: 'left',
      spindleDirection: 'cw',
      defaultSpindleSpeed: 40000,
      defaultFeedRate: 2500,
      defaultPlungeRate: 1000,
      defaultStepDown: 5.0,
      defaultCutDepthOverride: null,
      defaultFinishAllowance: 0,
      defaultXyPasses: 1,
      defaultXyStepOver: 0.1,
      defaultLeadRadius: 0,
      defaultCoolantM8: true,
      defaultCoolantM9: true,
      defaultPauseBefore: false,
      defaultSelector: { ...autoSel },
      color: '#ec4899',
      notes: '宝石切工艺 4mm 孔（6 号刀位）',
    },
  ]
}

export const OPERATION_KIND_META: Record<
  OperationKind,
  { label: string; shortLabel: string; defaultColor: string; defaultSource: GeometrySource }
> = {
  'point-drill': {
    label: '点钻 / 定位打孔',
    shortLabel: '点钻',
    defaultColor: '#f97316',
    defaultSource: 'holes',
  },
  'hole-mill': {
    label: '铣孔 / 内孔轮廓',
    shortLabel: '开孔',
    defaultColor: '#ef4444',
    defaultSource: 'holes',
  },
  'inner-contour': {
    label: '内轮廓 / 镂空内槽',
    shortLabel: '内槽',
    defaultColor: '#ec4899',
    defaultSource: 'holes',
  },
  'outer-rough': {
    label: '外轮廓开粗 / 切边',
    shortLabel: '开粗',
    defaultColor: '#2563eb',
    defaultSource: 'outer',
  },
  'outer-finish': {
    label: '外轮廓精修 / 抛光',
    shortLabel: '精修',
    defaultColor: '#16a34a',
    defaultSource: 'outer',
  },
  'open-engrave': {
    label: '沿线雕刻 / 开放曲线',
    shortLabel: '刻线',
    defaultColor: '#a855f7',
    defaultSource: 'open',
  },
}

/**
 * Default configurable "加工方式" dropdown items.
 * Users can rename, reorder, hide, or add factory-specific machining methods while binding each
 * item to one of the 6 core CAM engine cutting algorithms (`baseKind`).
 */
export function createDefaultMachiningMethods(): MachiningMethodOption[] {
  return [
    {
      id: 'method-point-drill',
      label: '点钻 / 定位打孔',
      shortLabel: '点钻',
      baseKind: 'point-drill',
      enabled: true,
      notes: '在圆孔圆心垂直啄钻打孔，不绕圈走轮廓',
    },
    {
      id: 'method-hole-mill',
      label: '铣孔 / 内孔轮廓',
      shortLabel: '开孔',
      baseKind: 'hole-mill',
      enabled: true,
      notes: '刀走在孔/卡槽内侧（自动内偏半个刀径）',
    },
    {
      id: 'method-inner-contour',
      label: '内轮廓 / 镂空内槽',
      shortLabel: '内槽',
      baseKind: 'inner-contour',
      enabled: true,
      notes: '刀走在镂空区域内侧，适合异形槽与大内窗',
    },
    {
      id: 'method-outer-rough',
      label: '外轮廓开粗 / 切边',
      shortLabel: '开粗',
      baseKind: 'outer-rough',
      enabled: true,
      notes: '刀走在外形外侧，支持留抛光余量与侧面多刀切边',
    },
    {
      id: 'method-outer-finish',
      label: '外轮廓精修 / 抛光',
      shortLabel: '精修',
      baseKind: 'outer-finish',
      enabled: true,
      notes: '刀贴紧外形外侧精修/钻石抛光，支持进退刀圆弧',
    },
    {
      id: 'method-open-engrave',
      label: '沿线雕刻 / 开放曲线',
      shortLabel: '刻线',
      baseKind: 'open-engrave',
      enabled: true,
      notes: '刀心直接压着开放线条走（不偏置，自动不重复走刀）',
    },
  ]
}

export function resolveOperationMethod(
  op: Pick<CamOperationConfig, 'kind' | 'methodId'>,
  methods: MachiningMethodOption[]
): MachiningMethodOption | undefined {
  if (op.methodId) {
    const exact = methods.find((m) => m.id === op.methodId)
    if (exact) return exact
  }
  return methods.find((m) => m.baseKind === op.kind) ?? methods[0]
}

export function createOperationTemplate(
  kind: OperationKind,
  tool?: ToolDefinition,
  idSuffix = Math.random().toString(36).slice(2, 7)
): CamOperationConfig {
  const meta = OPERATION_KIND_META[kind]
  const fallbackTool =
    tool ??
    createDefaultToolLibrary().find((t) =>
      kind === 'point-drill'
        ? t.type === 'drill'
        : kind === 'open-engrave'
          ? t.type === 'vbit'
          : kind === 'outer-finish'
            ? t.type === 'diamond'
            : kind === 'outer-rough'
              ? t.toolNumber === 2
              : t.toolNumber === 1
    ) ??
    createDefaultToolLibrary()[0]

  const isFinish = kind === 'outer-finish'
  const isRough = kind === 'outer-rough'
  const isEngrave = kind === 'open-engrave'
  const isDrill = kind === 'point-drill'

  return {
    id: `op-${kind}-${idSuffix}`,
    name: meta.label,
    enabled: true,
    kind,
    toolId: fallbackTool.id,
    toolNumber: fallbackTool.toolNumber,
    toolDiameter: fallbackTool.diameter,
    spindleSpeed: fallbackTool.defaultSpindleSpeed,
    feedRate: fallbackTool.defaultFeedRate,
    plungeRate: fallbackTool.defaultPlungeRate,
    finishAllowance: isRough ? 0.15 : 0,
    stepDown: isFinish ? 5.0 : isEngrave ? 0.5 : isDrill ? 1.5 : 1.5,
    cutDepthOverride: isEngrave ? 0.3 : null,
    xyPasses: 1,
    xyStepOver: 0.1,
    leadRadius: isFinish ? 2.0 : 0,
    leadArcSweep: fallbackTool.defaultLeadArcSweep ?? 90,
    leadOverlap: fallbackTool.defaultLeadOverlap ?? 0,
    useTabs: isRough || isFinish,
    cutDirection: 'inherit',
    millingType: fallbackTool.millingType ?? (fallbackTool.type === 'chamfer' ? 'chamfer' : '2d'),
    chamferWidth: fallbackTool.chamferWidth ?? 0.5,
    chamferBottomOffset: fallbackTool.chamferBottomOffset ?? 0.5,
    rampMethod: fallbackTool.rampMethod ?? 'angle',
    rampAngle: fallbackTool.rampAngle ?? 3,
    rampDepth: fallbackTool.rampDepth ?? 1.0,
    depthCutsEnabled: fallbackTool.depthCutsEnabled ?? false,
    depthMaxRoughStep: fallbackTool.depthMaxRoughStep ?? 2.0,
    depthFinishCount: fallbackTool.depthFinishCount ?? 0,
    depthFinishStep: fallbackTool.depthFinishStep ?? 1.0,
    depthCutOrder: fallbackTool.depthCutOrder ?? 'by-contour',
    depthKeepToolDown: fallbackTool.depthKeepToolDown ?? false,
    depthCutDirection: fallbackTool.depthCutDirection ?? 'step-down',
    compensationType: fallbackTool.compensationType ?? (isEngrave ? 'off' : 'computer'),
    compensationDirection: fallbackTool.compensationDirection ?? (isEngrave ? 'off' : 'left'),
    spindleDirection: fallbackTool.spindleDirection ?? 'cw',
    pauseBefore: fallbackTool.defaultPauseBefore ?? false,
    coolant: true,
    coolantM7: fallbackTool.defaultCoolantM7 ?? false,
    coolantM8: fallbackTool.defaultCoolantM8 ?? true,
    coolantM9: fallbackTool.defaultCoolantM9 ?? true,
    color: fallbackTool.color || meta.defaultColor,
    selector: {
      source: fallbackTool.defaultSelector?.source ?? 'auto',
      shapeFilter: fallbackTool.defaultSelector?.shapeFilter ?? 'all',
      layerFilter: fallbackTool.defaultSelector?.layerFilter ?? '',
      minSize: fallbackTool.defaultSelector?.minSize ?? 0,
      maxSize: fallbackTool.defaultSelector?.maxSize ?? 0,
    },
  }
}

/**
 * Create a complete CamOperationConfig directly from a ToolDefinition's bound parameters.
 * "Tool = Process": every tool in the library carries its own fixed milling mode, compensation,
 * spindle direction, feeds/speeds, depth, lead-in, and M8/M9/M00 switches.
 */
export function createOperationFromTool(
  tool: ToolDefinition,
  idSuffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`
): CamOperationConfig {
  const kind: OperationKind =
    tool.defaultKind ??
    (tool.type === 'diamond'
      ? 'outer-finish'
      : tool.type === 'drill'
        ? 'point-drill'
        : tool.type === 'vbit'
          ? 'open-engrave'
          : tool.toolNumber === 2
            ? 'outer-rough'
            : 'hole-mill')

  return {
    id: `op-${kind}-${idSuffix}`,
    name: tool.name,
    enabled: true,
    kind,
    millingType: tool.millingType ?? (tool.type === 'chamfer' ? 'chamfer' : '2d'),
    chamferWidth: tool.chamferWidth ?? 0.5,
    chamferBottomOffset: tool.chamferBottomOffset ?? 0.5,
    rampMethod: tool.rampMethod ?? 'angle',
    rampAngle: tool.rampAngle ?? 3,
    rampDepth: tool.rampDepth ?? 1.0,
    depthCutsEnabled: tool.depthCutsEnabled ?? false,
    depthMaxRoughStep: tool.depthMaxRoughStep ?? 2.0,
    depthFinishCount: tool.depthFinishCount ?? 0,
    depthFinishStep: tool.depthFinishStep ?? 1.0,
    depthCutOrder: tool.depthCutOrder ?? 'by-contour',
    depthKeepToolDown: tool.depthKeepToolDown ?? false,
    depthCutDirection: tool.depthCutDirection ?? 'step-down',
    compensationType: tool.compensationType ?? (kind === 'open-engrave' ? 'off' : 'computer'),
    compensationDirection: tool.compensationDirection ?? (kind === 'open-engrave' ? 'off' : 'left'),
    spindleDirection: tool.spindleDirection ?? 'cw',
    toolId: tool.id,
    toolNumber: tool.toolNumber,
    toolDiameter: tool.diameter,
    spindleSpeed: tool.defaultSpindleSpeed,
    feedRate: tool.defaultFeedRate,
    plungeRate: tool.defaultPlungeRate,
    finishAllowance: tool.defaultFinishAllowance ?? (kind === 'outer-rough' ? 0.03 : 0),
    stepDown: tool.defaultStepDown ?? 5.0,
    cutDepthOverride: tool.defaultCutDepthOverride ?? null,
    xyPasses: tool.defaultXyPasses ?? (kind === 'outer-rough' ? 2 : 1),
    xyStepOver: tool.defaultXyStepOver ?? 0.1,
    multiPassesEnabled: tool.multiPassesEnabled ?? (tool.defaultXyPasses ? tool.defaultXyPasses > 1 : false),
    multiRoughCount: tool.multiRoughCount ?? (tool.defaultXyPasses && tool.defaultXyPasses > 1 ? tool.defaultXyPasses : 1),
    multiRoughSpacing: tool.multiRoughSpacing ?? (tool.defaultXyPasses && tool.defaultXyPasses > 1 ? (tool.defaultXyStepOver ?? 0.1) : 5.0),
    multiFinishCount: tool.multiFinishCount ?? 0,
    multiFinishSpacing: tool.multiFinishSpacing ?? 0.5,
    multiSpringPasses: tool.multiSpringPasses ?? 0,
    multiApplyAllFinish: tool.multiApplyAllFinish ?? true,
    multiFinishDepthMode: tool.multiFinishDepthMode ?? 'all-depths',
    multiRoughDepthRule: tool.multiRoughDepthRule ?? 'every-n-cuts',
    multiRoughDepthInterval: tool.multiRoughDepthInterval ?? 1,
    multiRoughDepthFinishCount: tool.multiRoughDepthFinishCount ?? 1,
    multiPassOrder: tool.multiPassOrder ?? 'by-contour',
    multiRoughDirection: tool.multiRoughDirection ?? 'one-way',
    multiKeepToolDown: tool.multiKeepToolDown ?? false,
    leadRadius: tool.defaultLeadRadius ?? (kind === 'outer-finish' ? 0.3 : kind === 'outer-rough' ? 0.5 : 0),
    leadLineLength:
      tool.defaultLeadLineLength ??
      tool.defaultLeadRadius ??
      (kind === 'outer-finish' ? 0.3 : kind === 'outer-rough' ? 0.5 : 0),
    leadArcSweep: tool.defaultLeadArcSweep ?? 90,
    leadOverlap: tool.defaultLeadOverlap ?? 0,
    useTabs: false,
    cutDirection: 'inherit',
    pauseBefore: tool.defaultPauseBefore ?? false,
    coolant: tool.defaultCoolantM8 ?? true,
    coolantM7: tool.defaultCoolantM7 ?? false,
    coolantM8: tool.defaultCoolantM8 ?? true,
    coolantM9: tool.defaultCoolantM9 ?? true,
    color: tool.color,
    selector: {
      source: tool.defaultSelector?.source ?? 'auto',
      shapeFilter: tool.defaultSelector?.shapeFilter ?? 'all',
      layerFilter: tool.defaultSelector?.layerFilter ?? '',
      minSize: tool.defaultSelector?.minSize ?? 0,
      maxSize: tool.defaultSelector?.maxSize ?? 0,
    },
  }
}

/**
 * Apply all bound parameters from a ToolDefinition onto an existing CamOperationConfig.
 */
export function applyToolConfigToOperation(op: CamOperationConfig, tool: ToolDefinition): void {
  const fromTool = createOperationFromTool(tool)
  op.name = tool.name
  op.kind = fromTool.kind
  op.methodId = undefined
  op.millingType = fromTool.millingType
  op.chamferWidth = fromTool.chamferWidth
  op.chamferBottomOffset = fromTool.chamferBottomOffset
  op.rampMethod = fromTool.rampMethod
  op.rampAngle = fromTool.rampAngle
  op.rampDepth = fromTool.rampDepth
  op.depthCutsEnabled = fromTool.depthCutsEnabled
  op.depthMaxRoughStep = fromTool.depthMaxRoughStep
  op.depthFinishCount = fromTool.depthFinishCount
  op.depthFinishStep = fromTool.depthFinishStep
  op.depthCutOrder = fromTool.depthCutOrder
  op.depthKeepToolDown = fromTool.depthKeepToolDown
  op.depthCutDirection = fromTool.depthCutDirection
  op.compensationType = fromTool.compensationType
  op.compensationDirection = fromTool.compensationDirection
  op.spindleDirection = fromTool.spindleDirection
  op.toolId = fromTool.toolId
  op.toolNumber = fromTool.toolNumber
  op.toolDiameter = fromTool.toolDiameter
  op.spindleSpeed = fromTool.spindleSpeed
  op.feedRate = fromTool.feedRate
  op.plungeRate = fromTool.plungeRate
  op.finishAllowance = fromTool.finishAllowance
  op.stepDown = fromTool.stepDown
  op.cutDepthOverride = fromTool.cutDepthOverride
  op.xyPasses = fromTool.xyPasses
  op.xyStepOver = fromTool.xyStepOver
  op.multiPassesEnabled = fromTool.multiPassesEnabled
  op.multiRoughCount = fromTool.multiRoughCount
  op.multiRoughSpacing = fromTool.multiRoughSpacing
  op.multiFinishCount = fromTool.multiFinishCount
  op.multiFinishSpacing = fromTool.multiFinishSpacing
  op.multiSpringPasses = fromTool.multiSpringPasses
  op.multiApplyAllFinish = fromTool.multiApplyAllFinish
  op.multiFinishDepthMode = fromTool.multiFinishDepthMode
  op.multiRoughDepthRule = fromTool.multiRoughDepthRule
  op.multiRoughDepthInterval = fromTool.multiRoughDepthInterval
  op.multiRoughDepthFinishCount = fromTool.multiRoughDepthFinishCount
  op.multiPassOrder = fromTool.multiPassOrder
  op.multiRoughDirection = fromTool.multiRoughDirection
  op.multiKeepToolDown = fromTool.multiKeepToolDown
  op.leadRadius = fromTool.leadRadius
  op.leadLineLength = fromTool.leadLineLength
  op.leadArcSweep = fromTool.leadArcSweep
  op.leadOverlap = fromTool.leadOverlap
  op.pauseBefore = fromTool.pauseBefore
  op.coolant = fromTool.coolant
  op.coolantM7 = fromTool.coolantM7
  op.coolantM8 = fromTool.coolantM8
  op.coolantM9 = fromTool.coolantM9
  op.color = fromTool.color
  op.selector = { ...fromTool.selector }
}

/**
 * Default reusable Operation Presets Library (configurable by user in "工序库管理").
 * Selecting any item from "+ 加刀序" clones all its configured parameters into the active queue.
 */
export function createDefaultOperationPresets(): OperationPresetDefinition[] {
  return [
    {
      id: 'preset-op-hole-2mm',
      name: '2mm开孔（卡槽/内孔）',
      enabled: true,
      kind: 'hole-mill',
      toolId: 'tool-t1-endmill-20',
      toolNumber: 1,
      toolDiameter: 2.0,
      spindleSpeed: 50000,
      feedRate: 3000,
      plungeRate: 1500,
      finishAllowance: 0,
      stepDown: 5.0,
      cutDepthOverride: null,
      xyPasses: 1,
      xyStepOver: 0.1,
      leadRadius: 0,
      useTabs: false,
      cutDirection: 'inherit',
      pauseBefore: false,
      coolant: true,
      color: '#ef4444',
      selector: { source: 'auto', layerFilter: '', minSize: 0, maxSize: 0 },
      notes: '刀位1 · 2mm开孔一刀切穿，适合立牌插槽与常规内孔',
    },
    {
      id: 'preset-op-rough-3mm',
      name: '3mm开粗（外轮廓2刀）',
      enabled: true,
      kind: 'outer-rough',
      toolId: 'tool-t2-endmill-30',
      toolNumber: 2,
      toolDiameter: 3.0,
      spindleSpeed: 50000,
      feedRate: 4000,
      plungeRate: 1000,
      finishAllowance: 0.03,
      stepDown: 5.0,
      cutDepthOverride: null,
      xyPasses: 2,
      xyStepOver: 0.1,
      leadRadius: 0.5,
      useTabs: false,
      cutDirection: 'inherit',
      pauseBefore: false,
      coolant: true,
      color: '#2563eb',
      selector: { source: 'auto', layerFilter: '', minSize: 0, maxSize: 0 },
      notes: '刀位2 · 3mm开粗留余量 0.03mm，侧面 2 刀 × 0.10mm，R0.5 进退刀',
    },
    {
      id: 'preset-op-diamond-28',
      name: '2.8mm钻石精修',
      enabled: true,
      kind: 'outer-finish',
      toolId: 'tool-t3-diamond-28',
      toolNumber: 3,
      toolDiameter: 2.8,
      spindleSpeed: 50000,
      feedRate: 2000,
      plungeRate: 1000,
      finishAllowance: 0,
      stepDown: 5.0,
      cutDepthOverride: null,
      xyPasses: 1,
      xyStepOver: 0.1,
      leadRadius: 0.3,
      leadLineLength: 0.3,
      useTabs: false,
      cutDirection: 'inherit',
      pauseBefore: true,
      coolant: true,
      color: '#16a34a',
      selector: { source: 'auto', layerFilter: '', minSize: 0, maxSize: 0 },
      notes: '刀位3 · 2.8mm钻石精修高光 1 刀，R0.3 进退刀，换刀暂停',
    },
    {
      id: 'preset-op-drill-20',
      name: '宝石切2mm开孔 / 点钻',
      enabled: true,
      kind: 'point-drill',
      toolId: 'tool-t5-gem-hole-20',
      toolNumber: 5,
      toolDiameter: 2.0,
      spindleSpeed: 50000,
      feedRate: 2500,
      plungeRate: 1200,
      finishAllowance: 0,
      stepDown: 2.0,
      cutDepthOverride: null,
      xyPasses: 1,
      xyStepOver: 0.1,
      leadRadius: 0,
      useTabs: false,
      cutDirection: 'inherit',
      pauseBefore: false,
      coolant: true,
      color: '#a855f7',
      selector: { source: 'holes', layerFilter: '', minSize: 0, maxSize: 4 },
      notes: '刀位5 · 宝石切2mm开孔按孔中心定位钻孔，默认匹配 4mm 以下小孔',
    },
    {
      id: 'preset-op-inner-slot',
      name: '1.9mm细孔 / 镂空内槽',
      enabled: true,
      kind: 'inner-contour',
      toolId: 'tool-t1-hole-19',
      toolNumber: 1,
      toolDiameter: 1.9,
      spindleSpeed: 50000,
      feedRate: 2800,
      plungeRate: 1400,
      finishAllowance: 0,
      stepDown: 3.0,
      cutDepthOverride: null,
      xyPasses: 1,
      xyStepOver: 0.1,
      leadRadius: 0,
      useTabs: false,
      cutDirection: 'inherit',
      pauseBefore: false,
      coolant: true,
      color: '#ec4899',
      selector: { source: 'holes', layerFilter: '', minSize: 0, maxSize: 0 },
      notes: '刀位1 · 1.9mm开孔适合细小插槽或异形镂空内槽',
    },
    {
      id: 'preset-op-engrave-chamfer',
      name: '45° 倒角 / 沿线浅刻',
      enabled: true,
      kind: 'open-engrave',
      toolId: 'tool-t1-chamfer-45',
      toolNumber: 1,
      toolDiameter: 4.0,
      spindleSpeed: 30000,
      feedRate: 2500,
      plungeRate: 1000,
      finishAllowance: 0,
      stepDown: 0.5,
      cutDepthOverride: 0.3,
      xyPasses: 1,
      xyStepOver: 0.1,
      leadRadius: 0,
      useTabs: false,
      cutDirection: 'inherit',
      pauseBefore: false,
      coolant: true,
      color: '#f97316',
      selector: { source: 'open', layerFilter: '', minSize: 0, maxSize: 0 },
      notes: '刀位1 · 45° 倒角刀沿开放线无重复走刀，默认浅刻 0.3mm',
    },
  ]
}

/**
 * Standard AcrylicCAM default preset (Top Z=0, NcStudio / Mach3, Manual ZIP 3-op with Tabs).
 */
export function createDefaultCamParams(): CamParams {
  const operations: CamOperationConfig[] = [
    {
      id: 'hole',
      name: '工序1 · 开孔',
      enabled: true,
      kind: 'hole-mill',
      toolId: 'tool-t1-endmill-15',
      toolNumber: 1,
      toolDiameter: 1.5,
      spindleSpeed: 18000,
      feedRate: 1000,
      plungeRate: 350,
      finishAllowance: 0,
      stepDown: 1.0,
      cutDepthOverride: null,
      xyPasses: 1,
      xyStepOver: 0.1,
      leadRadius: 0,
      useTabs: false,
      cutDirection: 'inherit',
      pauseBefore: false,
      color: '#ef4444',
      selector: { source: 'auto', layerFilter: '', minSize: 0, maxSize: 0 },
    },
    {
      id: 'rough',
      name: '工序2 · 切边粗切',
      enabled: true,
      kind: 'outer-rough',
      toolId: 'tool-t2-endmill-30',
      toolNumber: 2,
      toolDiameter: 3.0,
      spindleSpeed: 18000,
      feedRate: 1800,
      plungeRate: 450,
      finishAllowance: 0.15,
      stepDown: 1.5,
      cutDepthOverride: null,
      xyPasses: 1,
      xyStepOver: 0.1,
      leadRadius: 0,
      useTabs: true,
      cutDirection: 'inherit',
      pauseBefore: false,
      color: '#2563eb',
      selector: { source: 'auto', layerFilter: '', minSize: 0, maxSize: 0 },
    },
    {
      id: 'finish',
      name: '工序3 · 精修光边',
      enabled: true,
      kind: 'outer-finish',
      toolId: 'tool-t4-finish-30',
      toolNumber: 3,
      toolDiameter: 3.0,
      spindleSpeed: 20000,
      feedRate: 1500,
      plungeRate: 400,
      finishAllowance: 0,
      stepDown: 5.0,
      cutDepthOverride: null,
      xyPasses: 1,
      xyStepOver: 0.1,
      leadRadius: 2.0,
      useTabs: true,
      cutDirection: 'inherit',
      pauseBefore: false,
      color: '#16a34a',
      selector: { source: 'auto', layerFilter: '', minSize: 0, maxSize: 0 },
    },
  ]

  return {
    originMode: 'bottom-left',
    frameMode: 'auto',
    minOuterPartSize: 0,
    cutDirection: 'cw',
    postDialect: 'ncstudio',
    pauseOnToolChange: false,
    coolantM8: false,
    pathOptimization: 'min-time',
    pathFilterTolerance: 0.015,
    arcFitting: true,
    material: {
      zZeroMode: 'top',
      thickness: 3.0,
      safeHeight: 5.0,
      approachHeight: 5.0,
      retractHeight: 5.0,
      throughCutAllowance: 0.2,
    },
    operations,
    hole: {
      enabled: true,
      toolDiameter: 1.5,
      stepDown: 1.0,
      spindleSpeed: 18000,
      feedRate: 1000,
      plungeRate: 350,
    },
    rough: {
      enabled: true,
      toolDiameter: 3.0,
      finishAllowance: 0.15,
      stepDown: 1.5,
      xyPasses: 1,
      xyStepOver: 0.1,
      leadRadius: 0,
      spindleSpeed: 18000,
      feedRate: 1800,
      plungeRate: 450,
    },
    finish: {
      enabled: true,
      toolDiameter: 3.0,
      finishAllowance: 0,
      xyPasses: 1,
      xyStepOver: 0.1,
      leadRadius: 2.0,
      spindleSpeed: 20000,
      feedRate: 1500,
      plungeRate: 400,
    },
    tabs: {
      enabled: true,
      count: 2,
      width: 1.5,
      height: 0.5,
    },
    exportMode: 'manual-zip',
  }
}

/**
 * High-speed engraving + Ø2.8 Diamond Polishing preset matching Mastercam Fanuc production NC
 * (Bottom Z=0, 50,000 RPM, T2 Ø3.0 rough 2x0.10mm w/ 0.03 stock + R0.5 lead,
 *  T3 Ø2.8 diamond polish 2x0.10mm + R0.3 lead, CCW, G43 H, ATC single file).
 */
export function createDiamondPolishCamParams(): CamParams {
  const operations: CamOperationConfig[] = [
    {
      id: 'hole',
      name: '开孔（按需启用）',
      enabled: false,
      kind: 'hole-mill',
      toolId: 'tool-t1-endmill-15',
      toolNumber: 1,
      toolDiameter: 1.5,
      spindleSpeed: 50000,
      feedRate: 1500,
      plungeRate: 1000,
      finishAllowance: 0,
      stepDown: 1.5,
      cutDepthOverride: null,
      xyPasses: 1,
      xyStepOver: 0.1,
      leadRadius: 0,
      useTabs: false,
      cutDirection: 'inherit',
      pauseBefore: false,
      color: '#ef4444',
      selector: { source: 'auto', layerFilter: '', minSize: 0, maxSize: 0 },
    },
    {
      id: 'rough',
      name: '3mm 铣刀开粗',
      enabled: true,
      kind: 'outer-rough',
      toolId: 'tool-t2-endmill-30',
      toolNumber: 2,
      toolDiameter: 3.0,
      spindleSpeed: 50000,
      feedRate: 4000,
      plungeRate: 1000,
      finishAllowance: 0.03,
      stepDown: 5.0,
      cutDepthOverride: null,
      xyPasses: 2,
      xyStepOver: 0.1,
      leadRadius: 0.5,
      useTabs: false,
      cutDirection: 'inherit',
      pauseBefore: false,
      color: '#2563eb',
      selector: { source: 'auto', layerFilter: '', minSize: 0, maxSize: 0 },
    },
    {
      id: 'finish',
      name: '2.8 钻石刀抛光',
      enabled: true,
      kind: 'outer-finish',
      toolId: 'tool-t3-diamond-28',
      toolNumber: 3,
      toolDiameter: 2.8,
      spindleSpeed: 50000,
      feedRate: 2000,
      plungeRate: 1000,
      finishAllowance: 0,
      stepDown: 5.0,
      cutDepthOverride: null,
      xyPasses: 2,
      xyStepOver: 0.1,
      leadRadius: 0.3,
      leadLineLength: 0.3,
      useTabs: false,
      cutDirection: 'inherit',
      pauseBefore: true,
      color: '#16a34a',
      selector: { source: 'auto', layerFilter: '', minSize: 0, maxSize: 0 },
    },
  ]

  return {
    originMode: 'mark-dot',
    frameMode: 'auto',
    minOuterPartSize: 8,
    cutDirection: 'ccw',
    postDialect: 'fanuc-mcam',
    pauseOnToolChange: true,
    coolantM8: false,
    pathOptimization: 'min-time',
    pathFilterTolerance: 0.015,
    arcFitting: true,
    material: {
      zZeroMode: 'bottom',
      thickness: 3.0,
      safeHeight: 24.0,
      approachHeight: 10.0,
      retractHeight: 6.0,
      throughCutAllowance: 0.0,
    },
    operations,
    hole: {
      enabled: false,
      toolDiameter: 1.5,
      stepDown: 1.5,
      spindleSpeed: 50000,
      feedRate: 1500,
      plungeRate: 1000,
    },
    rough: {
      enabled: true,
      toolDiameter: 3.0,
      finishAllowance: 0.03,
      stepDown: 5.0,
      xyPasses: 2,
      xyStepOver: 0.1,
      leadRadius: 0.5,
      spindleSpeed: 50000,
      feedRate: 4000,
      plungeRate: 1000,
    },
    finish: {
      enabled: true,
      toolDiameter: 2.8,
      finishAllowance: 0,
      xyPasses: 2,
      xyStepOver: 0.1,
      leadRadius: 0.3,
      spindleSpeed: 50000,
      feedRate: 2000,
      plungeRate: 1000,
    },
    tabs: {
      enabled: false,
      count: 2,
      width: 1.5,
      height: 0.5,
    },
    exportMode: 'atc-single',
  }
}

/**
 * Template 1: 开孔默认 (extracted from `开孔.NC` / `YOUNGSEOK BAE-01-1F-5MM路径.NC`):
 * - Bottom Z=0, Top Z=4.0mm, Safe Z=24mm (mid Z+20), Approach Z=10mm, Fast Retract Z+6mm @ F8000, CCW, M8/M9 ON
 * - T1: 2.8MM开孔 (Ø2.8, Ramp depth 2.0mm/rev + clean bottom, S50000, F2000, Plunge F1000, no lead, no M00)
 * - T2: 3MM开粗 (Ø3.0, 2D, 0.03 stock, 2x0.10mm XY keep-down, S50000, F4000, Plunge F1000, L0.5/R0.5/90°/Ov0, no M00)
 * - T3: 2.8MM钻石精修 (Ø2.8, 2D, 0 stock, 1x XY, S50000, F2000, Plunge F1000, L0.3/R0.3/90°/Ov0, M00 pause)
 */
export function createHoleTemplateParams(): CamParams {
  const operations: CamOperationConfig[] = [
    {
      id: 'hole',
      name: '2.8MM开孔',
      enabled: true,
      kind: 'hole-mill',
      toolId: 'tool-t1-hole-28',
      toolNumber: 1,
      toolDiameter: 2.8,
      spindleSpeed: 50000,
      feedRate: 2000,
      plungeRate: 1000,
      finishAllowance: 0,
      stepDown: 5.0,
      cutDepthOverride: null,
      xyPasses: 1,
      xyStepOver: 0.1,
      multiPassesEnabled: false,
      multiRoughCount: 1,
      multiRoughSpacing: 5.0,
      multiFinishCount: 0,
      multiFinishSpacing: 0.5,
      multiSpringPasses: 0,
      multiApplyAllFinish: true,
      multiFinishDepthMode: 'all-depths',
      multiRoughDepthRule: 'every-n-cuts',
      multiRoughDepthInterval: 1,
      multiRoughDepthFinishCount: 1,
      multiPassOrder: 'by-contour',
      multiRoughDirection: 'one-way',
      multiKeepToolDown: false,
      leadRadius: 0,
      leadLineLength: 0,
      leadArcSweep: 90,
      leadOverlap: 0,
      useTabs: false,
      cutDirection: 'inherit',
      millingType: 'ramp',
      rampMethod: 'depth',
      rampAngle: 3,
      rampDepth: 2.0,
      depthCutsEnabled: false,
      depthMaxRoughStep: 2.0,
      depthFinishCount: 0,
      depthFinishStep: 1.0,
      depthCutOrder: 'by-contour',
      depthKeepToolDown: false,
      depthCutDirection: 'step-down',
      compensationType: 'computer',
      compensationDirection: 'left',
      spindleDirection: 'cw',
      pauseBefore: false,
      coolant: true,
      coolantM7: false,
      coolantM8: true,
      coolantM9: true,
      color: '#fb7185',
      selector: { source: 'auto', layerFilter: '', minSize: 0, maxSize: 0 },
    },
    {
      id: 'rough',
      name: '3MM开粗',
      enabled: true,
      kind: 'outer-rough',
      toolId: 'tool-t2-endmill-30',
      toolNumber: 2,
      toolDiameter: 3.0,
      spindleSpeed: 50000,
      feedRate: 4000,
      plungeRate: 1000,
      finishAllowance: 0.03,
      stepDown: 5.0,
      cutDepthOverride: null,
      xyPasses: 2,
      xyStepOver: 0.1,
      multiPassesEnabled: true,
      multiRoughCount: 2,
      multiRoughSpacing: 0.1,
      multiFinishCount: 0,
      multiFinishSpacing: 0.5,
      multiSpringPasses: 0,
      multiApplyAllFinish: true,
      multiFinishDepthMode: 'all-depths',
      multiRoughDepthRule: 'every-n-cuts',
      multiRoughDepthInterval: 1,
      multiRoughDepthFinishCount: 1,
      multiPassOrder: 'by-contour',
      multiRoughDirection: 'one-way',
      multiKeepToolDown: true,
      leadRadius: 0.5,
      leadLineLength: 0.5,
      leadArcSweep: 90,
      leadOverlap: 0,
      useTabs: false,
      cutDirection: 'inherit',
      millingType: '2d',
      depthCutsEnabled: false,
      depthMaxRoughStep: 2.0,
      depthFinishCount: 0,
      depthFinishStep: 1.0,
      depthCutOrder: 'by-contour',
      depthKeepToolDown: false,
      depthCutDirection: 'step-down',
      compensationType: 'computer',
      compensationDirection: 'left',
      spindleDirection: 'cw',
      pauseBefore: false,
      coolant: true,
      coolantM7: false,
      coolantM8: true,
      coolantM9: true,
      color: '#2563eb',
      selector: { source: 'auto', layerFilter: '', minSize: 0, maxSize: 0 },
    },
    {
      id: 'finish',
      name: '2.8MM钻石精修',
      enabled: true,
      kind: 'outer-finish',
      toolId: 'tool-t3-diamond-28',
      toolNumber: 3,
      toolDiameter: 2.8,
      spindleSpeed: 50000,
      feedRate: 2000,
      plungeRate: 1000,
      finishAllowance: 0,
      stepDown: 5.0,
      cutDepthOverride: null,
      xyPasses: 1,
      xyStepOver: 0.1,
      multiPassesEnabled: false,
      multiRoughCount: 1,
      multiRoughSpacing: 5.0,
      multiFinishCount: 0,
      multiFinishSpacing: 0.5,
      multiSpringPasses: 0,
      multiApplyAllFinish: true,
      multiFinishDepthMode: 'all-depths',
      multiRoughDepthRule: 'every-n-cuts',
      multiRoughDepthInterval: 1,
      multiRoughDepthFinishCount: 1,
      multiPassOrder: 'by-contour',
      multiRoughDirection: 'one-way',
      multiKeepToolDown: false,
      leadRadius: 0.3,
      leadLineLength: 0.3,
      leadArcSweep: 90,
      leadOverlap: 0,
      useTabs: false,
      cutDirection: 'inherit',
      millingType: '2d',
      depthCutsEnabled: false,
      depthMaxRoughStep: 2.0,
      depthFinishCount: 0,
      depthFinishStep: 1.0,
      depthCutOrder: 'by-contour',
      depthKeepToolDown: false,
      depthCutDirection: 'step-down',
      compensationType: 'computer',
      compensationDirection: 'left',
      spindleDirection: 'cw',
      pauseBefore: true,
      coolant: true,
      coolantM7: false,
      coolantM8: true,
      coolantM9: true,
      color: '#16a34a',
      selector: { source: 'auto', layerFilter: '', minSize: 0, maxSize: 0 },
    },
  ]

  return {
    originMode: 'mark-dot',
    frameMode: 'auto',
    minOuterPartSize: 8,
    cutDirection: 'ccw',
    postDialect: 'fanuc-mcam',
    pauseOnToolChange: false,
    coolantM8: true,
    pathOptimization: 'min-time',
    pathFilterTolerance: 0.015,
    arcFitting: true,
    material: {
      zZeroMode: 'bottom',
      thickness: 4.0,
      safeHeight: 24.0,
      approachHeight: 10.0,
      retractHeight: 6.0,
      throughCutAllowance: 0.0,
    },
    operations,
    hole: {
      enabled: true,
      toolDiameter: 2.8,
      stepDown: 2.0,
      spindleSpeed: 50000,
      feedRate: 2000,
      plungeRate: 1000,
    },
    rough: {
      enabled: true,
      toolDiameter: 3.0,
      finishAllowance: 0.03,
      stepDown: 5.0,
      xyPasses: 2,
      xyStepOver: 0.1,
      leadRadius: 0.5,
      spindleSpeed: 50000,
      feedRate: 4000,
      plungeRate: 1000,
    },
    finish: {
      enabled: true,
      toolDiameter: 2.8,
      finishAllowance: 0,
      xyPasses: 1,
      xyStepOver: 0.1,
      leadRadius: 0.3,
      spindleSpeed: 50000,
      feedRate: 2000,
      plungeRate: 1000,
    },
    tabs: {
      enabled: false,
      count: 2,
      width: 1.5,
      height: 0.5,
    },
    exportMode: 'atc-single',
  }
}

/**
 * Template 2: 底座默认 (extracted from `底座.NC` / `韩国RON-1-加急.NC`):
 * - Bottom Z=0, Top Z=4.0mm, Safe Z=24mm (mid Z+20), Approach Z=10mm, Fast Retract Z+6mm @ F8000, CCW, M8/M9 ON
 * - T1: 2MM开孔 (Ø2.0, 2D direct Z0, S50000, F3000, Plunge F1500, 0 stock, no lead, no M00)
 * - T2: 3MM开粗 (Ø3.0, 2D, 0 stock, 2x0.10mm XY keep-down, S50000, F4000, Plunge F1000, L0.5/R0.5/90°/Ov0, no M00)
 * - T3: 2.8MM钻石抛光 (Ø2.8, 2D, 0 stock, 1x XY, S50000, F2000, Plunge F1000, L0.3/R0.3/90°/Ov0, M00 pause)
 */
export function createBaseTemplateParams(): CamParams {
  const operations: CamOperationConfig[] = [
    {
      id: 'hole',
      name: '2MM开孔',
      enabled: true,
      kind: 'hole-mill',
      toolId: 'tool-t1-endmill-20',
      toolNumber: 1,
      toolDiameter: 2.0,
      spindleSpeed: 50000,
      feedRate: 3000,
      plungeRate: 1500,
      finishAllowance: 0,
      stepDown: 5.0,
      cutDepthOverride: null,
      xyPasses: 1,
      xyStepOver: 0.1,
      multiPassesEnabled: false,
      multiRoughCount: 1,
      multiRoughSpacing: 5.0,
      multiFinishCount: 0,
      multiFinishSpacing: 0.5,
      multiSpringPasses: 0,
      multiApplyAllFinish: true,
      multiFinishDepthMode: 'all-depths',
      multiRoughDepthRule: 'every-n-cuts',
      multiRoughDepthInterval: 1,
      multiRoughDepthFinishCount: 1,
      multiPassOrder: 'by-contour',
      multiRoughDirection: 'one-way',
      multiKeepToolDown: false,
      leadRadius: 0,
      leadLineLength: 0,
      leadArcSweep: 90,
      leadOverlap: 0,
      useTabs: false,
      cutDirection: 'inherit',
      millingType: '2d',
      depthCutsEnabled: false,
      depthMaxRoughStep: 2.0,
      depthFinishCount: 0,
      depthFinishStep: 1.0,
      depthCutOrder: 'by-contour',
      depthKeepToolDown: false,
      depthCutDirection: 'step-down',
      compensationType: 'computer',
      compensationDirection: 'left',
      spindleDirection: 'cw',
      pauseBefore: false,
      coolant: true,
      coolantM7: false,
      coolantM8: true,
      coolantM9: true,
      color: '#ef4444',
      selector: { source: 'auto', layerFilter: '', minSize: 0, maxSize: 0 },
    },
    {
      id: 'rough',
      name: '3MM开粗',
      enabled: true,
      kind: 'outer-rough',
      toolId: 'tool-t2-endmill-30',
      toolNumber: 2,
      toolDiameter: 3.0,
      spindleSpeed: 50000,
      feedRate: 4000,
      plungeRate: 1000,
      finishAllowance: 0,
      stepDown: 5.0,
      cutDepthOverride: null,
      xyPasses: 2,
      xyStepOver: 0.1,
      multiPassesEnabled: true,
      multiRoughCount: 2,
      multiRoughSpacing: 0.1,
      multiFinishCount: 0,
      multiFinishSpacing: 0.5,
      multiSpringPasses: 0,
      multiApplyAllFinish: true,
      multiFinishDepthMode: 'all-depths',
      multiRoughDepthRule: 'every-n-cuts',
      multiRoughDepthInterval: 1,
      multiRoughDepthFinishCount: 1,
      multiPassOrder: 'by-contour',
      multiRoughDirection: 'one-way',
      multiKeepToolDown: true,
      leadRadius: 0.5,
      leadLineLength: 0.5,
      leadArcSweep: 90,
      leadOverlap: 0,
      useTabs: false,
      cutDirection: 'inherit',
      millingType: '2d',
      depthCutsEnabled: false,
      depthMaxRoughStep: 2.0,
      depthFinishCount: 0,
      depthFinishStep: 1.0,
      depthCutOrder: 'by-contour',
      depthKeepToolDown: false,
      depthCutDirection: 'step-down',
      compensationType: 'computer',
      compensationDirection: 'left',
      spindleDirection: 'cw',
      pauseBefore: false,
      coolant: true,
      coolantM7: false,
      coolantM8: true,
      coolantM9: true,
      color: '#2563eb',
      selector: { source: 'auto', layerFilter: '', minSize: 0, maxSize: 0 },
    },
    {
      id: 'finish',
      name: '2.8MM钻石抛光',
      enabled: true,
      kind: 'outer-finish',
      toolId: 'tool-t3-diamond-28',
      toolNumber: 3,
      toolDiameter: 2.8,
      spindleSpeed: 50000,
      feedRate: 2000,
      plungeRate: 1000,
      finishAllowance: 0,
      stepDown: 5.0,
      cutDepthOverride: null,
      xyPasses: 1,
      xyStepOver: 0.1,
      multiPassesEnabled: false,
      multiRoughCount: 1,
      multiRoughSpacing: 5.0,
      multiFinishCount: 0,
      multiFinishSpacing: 0.5,
      multiSpringPasses: 0,
      multiApplyAllFinish: true,
      multiFinishDepthMode: 'all-depths',
      multiRoughDepthRule: 'every-n-cuts',
      multiRoughDepthInterval: 1,
      multiRoughDepthFinishCount: 1,
      multiPassOrder: 'by-contour',
      multiRoughDirection: 'one-way',
      multiKeepToolDown: false,
      leadRadius: 0.3,
      leadLineLength: 0.3,
      leadArcSweep: 90,
      leadOverlap: 0,
      useTabs: false,
      cutDirection: 'inherit',
      millingType: '2d',
      depthCutsEnabled: false,
      depthMaxRoughStep: 2.0,
      depthFinishCount: 0,
      depthFinishStep: 1.0,
      depthCutOrder: 'by-contour',
      depthKeepToolDown: false,
      depthCutDirection: 'step-down',
      compensationType: 'computer',
      compensationDirection: 'left',
      spindleDirection: 'cw',
      pauseBefore: true,
      coolant: true,
      coolantM7: false,
      coolantM8: true,
      coolantM9: true,
      color: '#16a34a',
      selector: { source: 'auto', layerFilter: '', minSize: 0, maxSize: 0 },
    },
  ]

  return {
    originMode: 'mark-dot',
    frameMode: 'auto',
    minOuterPartSize: 8,
    cutDirection: 'ccw',
    postDialect: 'fanuc-mcam',
    pauseOnToolChange: false,
    coolantM8: true,
    pathOptimization: 'min-time',
    pathFilterTolerance: 0.015,
    arcFitting: true,
    material: {
      zZeroMode: 'bottom',
      thickness: 4.0,
      safeHeight: 24.0,
      approachHeight: 10.0,
      retractHeight: 6.0,
      throughCutAllowance: 0.0,
    },
    operations,
    hole: {
      enabled: true,
      toolDiameter: 2.0,
      stepDown: 5.0,
      spindleSpeed: 50000,
      feedRate: 3000,
      plungeRate: 1500,
    },
    rough: {
      enabled: true,
      toolDiameter: 3.0,
      finishAllowance: 0,
      stepDown: 5.0,
      xyPasses: 2,
      xyStepOver: 0.1,
      leadRadius: 0.5,
      spindleSpeed: 50000,
      feedRate: 4000,
      plungeRate: 1000,
    },
    finish: {
      enabled: true,
      toolDiameter: 2.8,
      finishAllowance: 0,
      xyPasses: 1,
      xyStepOver: 0.1,
      leadRadius: 0.3,
      spindleSpeed: 50000,
      feedRate: 2000,
      plungeRate: 1000,
    },
    tabs: {
      enabled: false,
      count: 2,
      width: 1.5,
      height: 0.5,
    },
    exportMode: 'atc-single',
  }
}

/** Backward-compatible alias pointing to the 底座默认 3-tool preset */
export function createProduction3OpFanucParams(): CamParams {
  return createBaseTemplateParams()
}

/**
 * Template 3: 混排默认（同色同图层同时含「底座长条卡槽 + 挂件圆孔」自动分流）：
 * - 第1步 T1 2MM开槽：仅长条卡槽 (slot) → 2D直切 Z0 (F3000/Z1500)
 * - 第2步 T1 2MM圆孔：仅圆孔 (circle) → 斜插 2.0mm/圈 + 清底 (F2000/Z1000)，与第1步同刀不换刀连续切
 * - 第3步 T2 3MM开粗：全部外轮廓 → 2D 径向2刀×0.10mm不提刀 / 余0.03 / L0.5+R0.5/90°
 * - 第4步 T3 2.8MM钻石精修：全部外轮廓 → 2D 1刀 / 余0 / L0.3+R0.3/90° / M00暂停
 */
export function createMixedHoleAndBaseTemplateParams(): CamParams {
  const base = createHoleTemplateParams()
  const slotOp: CamOperationConfig = {
    id: 'hole-slot',
    name: '2MM卡槽(底座)',
    enabled: true,
    kind: 'hole-mill',
    toolId: 'tool-t1-endmill-20',
    toolNumber: 1,
    toolDiameter: 2.0,
    spindleSpeed: 50000,
    feedRate: 3000,
    plungeRate: 1500,
    finishAllowance: 0,
    stepDown: 5.0,
    cutDepthOverride: null,
    xyPasses: 1,
    xyStepOver: 0.1,
    multiPassesEnabled: false,
    multiRoughCount: 1,
    multiRoughSpacing: 5.0,
    multiFinishCount: 0,
    multiFinishSpacing: 0.5,
    multiSpringPasses: 0,
    multiApplyAllFinish: true,
    multiFinishDepthMode: 'all-depths',
    multiRoughDepthRule: 'every-n-cuts',
    multiRoughDepthInterval: 1,
    multiRoughDepthFinishCount: 1,
    multiPassOrder: 'by-contour',
    multiRoughDirection: 'one-way',
    multiKeepToolDown: false,
    leadRadius: 0,
    leadLineLength: 0,
    leadArcSweep: 90,
    leadOverlap: 0,
    useTabs: false,
    cutDirection: 'inherit',
    millingType: '2d',
    depthCutsEnabled: false,
    depthMaxRoughStep: 2.0,
    depthFinishCount: 0,
    depthFinishStep: 1.0,
    depthCutOrder: 'by-contour',
    depthKeepToolDown: false,
    depthCutDirection: 'step-down',
    compensationType: 'computer',
    compensationDirection: 'left',
    spindleDirection: 'cw',
    pauseBefore: false,
    coolant: true,
    coolantM7: false,
    coolantM8: true,
    coolantM9: true,
    color: '#ef4444',
    selector: { source: 'holes', shapeFilter: 'slot', layerFilter: '', minSize: 0, maxSize: 0 },
  }

  const circleOp: CamOperationConfig = {
    ...base.operations[0],
    id: 'hole-circle',
    name: '2MM圆孔(斜插)',
    toolId: 'tool-t1-endmill-20',
    toolNumber: 1,
    toolDiameter: 2.0,
    color: '#f97316',
    selector: { source: 'holes', shapeFilter: 'circle', layerFilter: '', minSize: 0, maxSize: 0 },
  }

  return {
    ...base,
    operations: [slotOp, circleOp, base.operations[1], base.operations[2]],
  }
}

export type ToolMoveKind =
  | 'rapid'
  | 'plunge'
  | 'cut'
  | 'lead-in'
  | 'lead-out'
  | 'tab-up'
  | 'tab-cut'
  | 'tab-down'
  | 'retract-feed'

export interface ArcMoveMeta {
  /** true = G02 (CW), false = G03 (CCW) */
  cw: boolean
  cx: number
  cy: number
  /** Incremental center offset from arc start point */
  i: number
  j: number
  radius: number
}

export interface ToolMove {
  kind: ToolMoveKind
  x: number
  y: number
  z: number
  feed?: number
  arc?: ArcMoveMeta
}

export interface TabMarker {
  id: string
  loopId: string
  operation: string
  /** Center point of the tab on the offset toolpath */
  position: Point2D
  /** Center point projected onto the part outer contour */
  contourPosition: Point2D
  /** Tab bridge width in mm */
  width: number
  /** Tab bridge height in mm */
  height: number
  /** Arc-length start & end along offset loop where tool is lifted */
  startDist: number
  endDist: number
}

export interface PreviewPathSegment {
  points: Point2D[]
  closed: boolean
  isLead?: boolean
  isRapid?: boolean
  isDrillPoint?: boolean
}

export interface ToolpathPass {
  loopId: string
  zDepth: number
  moves: ToolMove[]
  isBottomPass: boolean
  hasTabs: boolean
}

export interface OperationToolpath {
  id: string
  kind: OperationKind
  name: string
  color: string
  toolNumber: number
  toolDiameter: number
  spindleSpeed: number
  feedRate: number
  plungeRate: number
  finishAllowance: number
  millingType?: MillingType
  compensationType?: CompensationType
  compensationDirection?: CompensationDirection
  spindleDirection?: SpindleDirection
  pauseBefore: boolean
  coolant?: boolean
  coolantM7?: boolean
  coolantM8?: boolean
  coolantM9?: boolean
  /** Number of matched DXF geometry features (loops/holes/open chains) */
  matchedCount: number
  passes: ToolpathPass[]
  previewSegments: PreviewPathSegment[]
  tabs: TabMarker[]
  warnings: string[]
  estimatedLengthMm: number
  estimatedRapidMm: number
  estimatedTimeSec: number
}

export interface PathOptimizationStats {
  mode: PathOptimizationMode
  unoptimizedRapidMm: number
  optimizedRapidMm: number
  rapidSavedMm: number
  timeSavedSec: number
  openChainCount: number
  mergedOpenSegments: number
  dedupedOpenSegments: number
  /** Number of G2/G3 contour arcs fitted by the path filter */
  arcsFitted: number
  /** Number of redundant G1 lines eliminated by simplification & arc fitting */
  linesReduced: number
}

export interface CamGenerationResult {
  finalDepth: number
  /** Dynamic ordered operation toolpaths */
  operations: OperationToolpath[]
  /** Legacy shortcuts pointing to matching operations (or empty placeholders) */
  hole: OperationToolpath
  rough: OperationToolpath
  finish: OperationToolpath
  /** Unique visual tab markers (preferring finish / outer contour positions) */
  visualTabs: TabMarker[]
  optimizationStats: PathOptimizationStats
  warnings: string[]
  totalLengthMm: number
  totalRapidMm: number
  totalTimeSec: number
}

export interface GeneratedNcFile {
  filename: string
  operationId: string
  title: string
  content: string
  lineCount: number
}

import {
  createBaseTemplateParams,
  createDefaultCamParams,
  createDefaultMachiningMethods,
  createDefaultOperationPresets,
  createDefaultToolLibrary,
  createHoleTemplateParams,
  createMixedHoleAndBaseTemplateParams,
  type CamParams,
  type CamProcessProfile,
  type MachiningMethodOption,
  type OperationPresetDefinition,
  type ToolDefinition,
} from './types'

const STORAGE_TOOLS_KEY = 'acryliccam_tool_library_v5'
const STORAGE_OP_PRESETS_KEY = 'acryliccam_op_presets_v2'
const STORAGE_MACHINING_METHODS_KEY = 'acryliccam_machining_methods_v1'
const STORAGE_PROFILES_KEY = 'acryliccam_profiles_v2'
const STORAGE_DEFAULT_PROFILE_KEY = 'acryliccam_default_profile_id_v3'

export const BUILTIN_HOLE_TEMPLATE_ID = 'builtin-template-kaikong'
export const BUILTIN_PRODUCTION_3OP_ID = 'builtin-production-3op'
export const BUILTIN_MIXED_TEMPLATE_ID = 'builtin-template-mixed'

export interface CamBackupBundle {
  version: 3
  exportedAt: number
  /** CNC tool library (all magazine slots & custom tools) */
  tools: ToolDefinition[]
  /** Configurable "+ 加刀序" operation presets library */
  operationPresets: OperationPresetDefinition[]
  /** Configurable "加工方式" dropdown options */
  machiningMethods: MachiningMethodOption[]
  /** All saved custom process profiles */
  customProfiles: CamProcessProfile[]
  /** Startup default profile ID */
  defaultProfileId: string
  /** Currently active profile ID at export time */
  activeProfileId?: string
  /** Current live workbench params & operation stack at export time */
  currentParams?: CamParams
}

export function cloneCamParams(params: CamParams): CamParams {
  return JSON.parse(JSON.stringify(params)) as CamParams
}

export function getBuiltInProfiles(): CamProcessProfile[] {
  return [
    {
      id: BUILTIN_HOLE_TEMPLATE_ID,
      name: '开孔默认 · 2.8mm斜插开孔 + 3mm开粗 + 2.8mm钻石精修',
      description:
        '依据 开孔.NC：50000RPM · 底面Z0 · 逆时针(G2) · M8/M9 · T1(2.8mm斜插2mm/圈 F2000/Z1000) + T2(3mm开粗 2刀×0.10不提刀/余0.03/L0.5+R0.5) + T3(2.8mm钻石精修 1刀/L0.3+R0.3/M00暂停)',
      builtIn: true,
      updatedAt: 0,
      params: createHoleTemplateParams(),
    },
    {
      id: BUILTIN_PRODUCTION_3OP_ID,
      name: '底座默认 · 2mm直切开槽 + 3mm开粗 + 2.8mm钻石抛光',
      description:
        '依据 底座.NC：50000RPM · 底面Z0 · 逆时针(G2) · M8/M9 · T1(2mm2D直切 F3000/Z1500) + T2(3mm开粗 2刀×0.10不提刀/余0/L0.5+R0.5) + T3(2.8mm钻石抛光 1刀/L0.3+R0.3/M00暂停)',
      builtIn: true,
      updatedAt: 0,
      params: createBaseTemplateParams(),
    },
    {
      id: BUILTIN_MIXED_TEMPLATE_ID,
      name: '混排默认 · 卡槽直切 + 圆孔斜插 + 3mm开粗 + 2.8mm钻石精修',
      description:
        '同色同图层混排专用：按形状自动分流 → T1(2mm直切仅长条卡槽) + T1(2mm斜插仅圆孔，同刀不换刀) + T2(3mm开粗全部外形) + T3(2.8mm钻石精修)',
      builtIn: true,
      updatedAt: 0,
      params: createMixedHoleAndBaseTemplateParams(),
    },
  ]
}

function safeReadJson<T>(key: string): T | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null
    const raw = window.localStorage.getItem(key)
    if (!raw) return null
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

function safeWriteJson(key: string, value: unknown): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Ignore quota/private-mode errors gracefully
  }
}

function normalizeLoadedTool(t: ToolDefinition): ToolDefinition {
  return {
    ...t,
    defaultKind:
      t.defaultKind ??
      (t.type === 'diamond'
        ? 'outer-finish'
        : t.type === 'drill'
          ? 'point-drill'
          : t.type === 'vbit'
            ? 'open-engrave'
            : t.toolNumber === 2
              ? 'outer-rough'
              : 'hole-mill'),
    millingType: t.millingType ?? (t.type === 'chamfer' ? 'chamfer' : '2d'),
    chamferWidth: t.chamferWidth ?? 0.5,
    chamferBottomOffset: t.chamferBottomOffset ?? 0.5,
    rampMethod: t.rampMethod ?? 'angle',
    rampAngle: t.rampAngle ?? 3,
    rampDepth: t.rampDepth ?? 1.0,
    depthCutsEnabled: t.depthCutsEnabled ?? false,
    depthMaxRoughStep: t.depthMaxRoughStep ?? 2.0,
    depthFinishCount: t.depthFinishCount ?? 0,
    depthFinishStep: t.depthFinishStep ?? 1.0,
    depthCutOrder: t.depthCutOrder ?? 'by-contour',
    depthKeepToolDown: t.depthKeepToolDown ?? false,
    depthCutDirection: t.depthCutDirection ?? 'step-down',
    compensationType: t.compensationType ?? (t.type === 'vbit' ? 'off' : 'computer'),
    compensationDirection: t.compensationDirection ?? (t.type === 'vbit' ? 'off' : 'left'),
    spindleDirection: t.spindleDirection ?? 'cw',
    defaultStepDown: t.defaultStepDown ?? 5.0,
    defaultCutDepthOverride: t.defaultCutDepthOverride ?? null,
    defaultFinishAllowance: t.defaultFinishAllowance ?? (t.toolNumber === 2 ? 0.03 : 0),
    defaultXyPasses: t.defaultXyPasses ?? (t.toolNumber === 2 ? 2 : 1),
    defaultXyStepOver: t.defaultXyStepOver ?? 0.1,
    multiPassesEnabled: t.multiPassesEnabled ?? (t.defaultXyPasses ? t.defaultXyPasses > 1 : false),
    multiRoughCount: t.multiRoughCount ?? (t.defaultXyPasses && t.defaultXyPasses > 1 ? t.defaultXyPasses : 1),
    multiRoughSpacing: t.multiRoughSpacing ?? (t.defaultXyPasses && t.defaultXyPasses > 1 ? (t.defaultXyStepOver ?? 0.1) : 5.0),
    multiFinishCount: t.multiFinishCount ?? 0,
    multiFinishSpacing: t.multiFinishSpacing ?? 0.5,
    multiSpringPasses: t.multiSpringPasses ?? 0,
    multiApplyAllFinish: t.multiApplyAllFinish ?? true,
    multiFinishDepthMode: t.multiFinishDepthMode ?? 'all-depths',
    multiRoughDepthRule: t.multiRoughDepthRule ?? 'every-n-cuts',
    multiRoughDepthInterval: t.multiRoughDepthInterval ?? 1,
    multiRoughDepthFinishCount: t.multiRoughDepthFinishCount ?? 1,
    multiPassOrder: t.multiPassOrder ?? 'by-contour',
    multiRoughDirection: t.multiRoughDirection ?? 'one-way',
    multiKeepToolDown: t.multiKeepToolDown ?? false,
    defaultLeadRadius: t.defaultLeadRadius ?? (t.type === 'diamond' ? 0.3 : t.toolNumber === 2 ? 0.5 : 0),
    defaultLeadLineLength:
      t.defaultLeadLineLength ??
      t.defaultLeadRadius ??
      (t.type === 'diamond' ? 0.3 : t.toolNumber === 2 ? 0.5 : 0),
    defaultLeadArcSweep: t.defaultLeadArcSweep ?? 90,
    defaultLeadOverlap: t.defaultLeadOverlap ?? 0,
    defaultCoolantM7: t.defaultCoolantM7 ?? false,
    defaultCoolantM8: t.defaultCoolantM8 ?? true,
    defaultCoolantM9: t.defaultCoolantM9 ?? true,
    defaultPauseBefore: t.defaultPauseBefore ?? t.type === 'diamond',
    defaultSelector: {
      source: t.defaultSelector?.source ?? 'auto',
      shapeFilter: t.defaultSelector?.shapeFilter ?? 'all',
      layerFilter: t.defaultSelector?.layerFilter ?? '',
      minSize: t.defaultSelector?.minSize ?? 0,
      maxSize: t.defaultSelector?.maxSize ?? 0,
    },
  }
}

export function loadToolLibrary(): ToolDefinition[] {
  const saved = safeReadJson<ToolDefinition[]>(STORAGE_TOOLS_KEY)
  if (Array.isArray(saved) && saved.length > 0) {
    return saved.map(normalizeLoadedTool)
  }
  return createDefaultToolLibrary()
}

export function saveToolLibrary(tools: ToolDefinition[]): void {
  safeWriteJson(STORAGE_TOOLS_KEY, tools)
}

export function loadOperationPresets(): OperationPresetDefinition[] {
  const saved = safeReadJson<OperationPresetDefinition[]>(STORAGE_OP_PRESETS_KEY)
  if (Array.isArray(saved) && saved.length > 0) {
    return saved.map((op) => ({
      ...op,
      coolant: op.coolant ?? true,
      selector: {
        source: op.selector?.source ?? 'auto',
        layerFilter: op.selector?.layerFilter ?? '',
        minSize: op.selector?.minSize ?? 0,
        maxSize: op.selector?.maxSize ?? 0,
      },
    }))
  }
  return createDefaultOperationPresets()
}

export function saveOperationPresets(presets: OperationPresetDefinition[]): void {
  safeWriteJson(STORAGE_OP_PRESETS_KEY, presets)
}

export function loadMachiningMethods(): MachiningMethodOption[] {
  const saved = safeReadJson<MachiningMethodOption[]>(STORAGE_MACHINING_METHODS_KEY)
  if (Array.isArray(saved) && saved.length > 0) {
    return saved.map((m) => ({
      ...m,
      enabled: m.enabled !== false,
      shortLabel: m.shortLabel || m.label.slice(0, 4),
    }))
  }
  return createDefaultMachiningMethods()
}

export function saveMachiningMethods(methods: MachiningMethodOption[]): void {
  safeWriteJson(STORAGE_MACHINING_METHODS_KEY, methods)
}

export function loadCustomProfiles(): CamProcessProfile[] {
  const saved = safeReadJson<CamProcessProfile[]>(STORAGE_PROFILES_KEY)
  if (!Array.isArray(saved)) return []
  return saved
    .filter((p) => p && typeof p.id === 'string' && p.params && Array.isArray(p.params.operations))
    .map((p) => ({
      ...p,
      builtIn: false,
      params: normalizeLoadedParams(p.params),
    }))
}

export function saveCustomProfiles(profiles: CamProcessProfile[]): void {
  const onlyCustom = profiles.filter((p) => !p.builtIn)
  safeWriteJson(STORAGE_PROFILES_KEY, onlyCustom)
}

export function loadDefaultProfileId(): string {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return BUILTIN_PRODUCTION_3OP_ID
    return window.localStorage.getItem(STORAGE_DEFAULT_PROFILE_KEY) || BUILTIN_PRODUCTION_3OP_ID
  } catch {
    return BUILTIN_PRODUCTION_3OP_ID
  }
}

export function saveDefaultProfileId(profileId: string): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.setItem(STORAGE_DEFAULT_PROFILE_KEY, profileId)
  } catch {
    // Ignore storage errors
  }
}

/**
 * Normalize loaded params so older/partial saved profiles receive any new default fields cleanly.
 */
export function normalizeLoadedParams(raw: Partial<CamParams>): CamParams {
  const base = createDefaultCamParams()
  return {
    ...base,
    ...raw,
    coolantM8: raw.coolantM8 ?? false,
    pathOptimization: raw.pathOptimization ?? 'min-time',
    pathFilterTolerance: raw.pathFilterTolerance ?? 0.015,
    arcFitting: raw.arcFitting ?? true,
    material: { ...base.material, ...(raw.material ?? {}) },
    tabs: { ...base.tabs, ...(raw.tabs ?? {}) },
    hole: { ...base.hole, ...(raw.hole ?? {}) },
    rough: { ...base.rough, ...(raw.rough ?? {}) },
    finish: { ...base.finish, ...(raw.finish ?? {}) },
    operations:
      Array.isArray(raw.operations) && raw.operations.length > 0
        ? raw.operations.map((op) => {
            const fallbackCoolant = op.coolant ?? raw.coolantM8 ?? true
            return {
              ...op,
              millingType: op.millingType ?? '2d',
              chamferWidth: op.chamferWidth ?? 0.5,
              chamferBottomOffset: op.chamferBottomOffset ?? 0.5,
              rampMethod: op.rampMethod ?? 'angle',
              rampAngle: op.rampAngle ?? 3,
              rampDepth: op.rampDepth ?? 1.0,
              depthCutsEnabled: op.depthCutsEnabled ?? false,
              depthMaxRoughStep: op.depthMaxRoughStep ?? 2.0,
              depthFinishCount: op.depthFinishCount ?? 0,
              depthFinishStep: op.depthFinishStep ?? 1.0,
              depthCutOrder: op.depthCutOrder ?? 'by-contour',
              depthKeepToolDown: op.depthKeepToolDown ?? false,
              depthCutDirection: op.depthCutDirection ?? 'step-down',
              compensationType:
                op.compensationType ?? (op.kind === 'open-engrave' ? 'off' : 'computer'),
              compensationDirection:
                op.compensationDirection ?? (op.kind === 'open-engrave' ? 'off' : 'left'),
              spindleDirection: op.spindleDirection ?? 'cw',
              coolant: fallbackCoolant,
              coolantM7: op.coolantM7 ?? false,
              coolantM8: op.coolantM8 ?? fallbackCoolant,
              coolantM9: op.coolantM9 ?? fallbackCoolant,
              leadRadius: op.leadRadius ?? 0,
              leadLineLength: op.leadLineLength ?? op.leadRadius ?? 0,
              leadArcSweep: op.leadArcSweep ?? 90,
              leadOverlap: op.leadOverlap ?? 0,
              multiPassesEnabled: op.multiPassesEnabled ?? ((op.xyPasses ?? 1) > 1),
              multiRoughCount: op.multiRoughCount ?? ((op.xyPasses ?? 1) > 1 ? op.xyPasses : 1),
              multiRoughSpacing: op.multiRoughSpacing ?? ((op.xyPasses ?? 1) > 1 ? (op.xyStepOver ?? 0.1) : 5.0),
              multiFinishCount: op.multiFinishCount ?? 0,
              multiFinishSpacing: op.multiFinishSpacing ?? 0.5,
              multiSpringPasses: op.multiSpringPasses ?? 0,
              multiApplyAllFinish: op.multiApplyAllFinish ?? true,
              multiFinishDepthMode: op.multiFinishDepthMode ?? 'all-depths',
              multiRoughDepthRule: op.multiRoughDepthRule ?? 'every-n-cuts',
              multiRoughDepthInterval: op.multiRoughDepthInterval ?? 1,
              multiRoughDepthFinishCount: op.multiRoughDepthFinishCount ?? 1,
              multiPassOrder: op.multiPassOrder ?? 'by-contour',
              multiRoughDirection: op.multiRoughDirection ?? 'one-way',
              multiKeepToolDown: op.multiKeepToolDown ?? ((op.xyPasses ?? 1) > 1),
              selector: {
                source: op.selector?.source ?? 'auto',
                shapeFilter: op.selector?.shapeFilter ?? 'all',
                layerFilter: op.selector?.layerFilter ?? '',
                minSize: op.selector?.minSize ?? 0,
                maxSize: op.selector?.maxSize ?? 0,
              },
            }
          })
        : base.operations,
  }
}

export function serializeBackupBundle(
  tools: ToolDefinition[],
  customProfiles: CamProcessProfile[],
  defaultProfileId: string,
  operationPresets: OperationPresetDefinition[] = createDefaultOperationPresets(),
  machiningMethods: MachiningMethodOption[] = createDefaultMachiningMethods(),
  activeProfileId?: string,
  currentParams?: CamParams
): string {
  const bundle: CamBackupBundle = {
    version: 3,
    exportedAt: Date.now(),
    tools,
    operationPresets,
    machiningMethods,
    customProfiles: customProfiles.filter((p) => !p.builtIn),
    defaultProfileId,
    activeProfileId,
    currentParams: currentParams ? cloneCamParams(currentParams) : undefined,
  }
  return JSON.stringify(bundle, null, 2)
}

export function parseBackupBundle(jsonText: string): CamBackupBundle {
  const parsed = JSON.parse(jsonText) as Partial<CamBackupBundle>
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('无效的配置 JSON 文件')
  }
  const tools =
    Array.isArray(parsed.tools) && parsed.tools.length > 0
      ? parsed.tools.map(normalizeLoadedTool)
      : createDefaultToolLibrary()
  const operationPresets =
    Array.isArray(parsed.operationPresets) && parsed.operationPresets.length > 0
      ? parsed.operationPresets.map((op) => ({
          ...op,
          coolant: op.coolant ?? true,
          selector: {
            source: op.selector?.source ?? 'auto',
            layerFilter: op.selector?.layerFilter ?? '',
            minSize: op.selector?.minSize ?? 0,
            maxSize: op.selector?.maxSize ?? 0,
          },
        }))
      : createDefaultOperationPresets()
  const machiningMethods =
    Array.isArray(parsed.machiningMethods) && parsed.machiningMethods.length > 0
      ? parsed.machiningMethods.map((m) => ({
          ...m,
          enabled: m.enabled !== false,
          shortLabel: m.shortLabel || m.label.slice(0, 4),
        }))
      : createDefaultMachiningMethods()
  const customProfiles = Array.isArray(parsed.customProfiles)
    ? parsed.customProfiles
        .filter((p) => p && typeof p.id === 'string' && p.params)
        .map((p) => ({
          ...p,
          builtIn: false,
          params: normalizeLoadedParams(p.params),
        }))
    : []
  const defaultProfileId =
    typeof parsed.defaultProfileId === 'string' && parsed.defaultProfileId
      ? parsed.defaultProfileId
      : BUILTIN_PRODUCTION_3OP_ID
  const activeProfileId =
    typeof parsed.activeProfileId === 'string' && parsed.activeProfileId
      ? parsed.activeProfileId
      : undefined
  const currentParams =
    parsed.currentParams && typeof parsed.currentParams === 'object'
      ? normalizeLoadedParams(parsed.currentParams)
      : undefined

  return {
    version: 3,
    exportedAt: parsed.exportedAt ?? Date.now(),
    tools,
    operationPresets,
    machiningMethods,
    customProfiles,
    defaultProfileId,
    activeProfileId,
    currentParams,
  }
}

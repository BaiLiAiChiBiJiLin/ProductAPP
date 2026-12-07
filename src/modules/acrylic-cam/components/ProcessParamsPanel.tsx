import { useMemo, useState } from 'react'
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  BookmarkPlus,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Download,
  FileDown,
  FileUp,
  Layers,
  Plus,
  Save,
  Star,
  Trash2,
  Wrench,
} from 'lucide-react'
import {
  applyToolConfigToOperation,
  createOperationFromTool,
  type CamGenerationResult,
  type CamOperationConfig,
  type CamParams,
  type CamProcessProfile,
  type CutDirection,
  type GeometryShapeFilter,
  type GeometrySource,
  type MultiFinishDepthMode,
  type ToolDefinition,
} from '../cam'

type Props = {
  params: CamParams
  camResult: CamGenerationResult | null
  hasContours: boolean
  tools: ToolDefinition[]
  profiles: CamProcessProfile[]
  activeProfileId: string
  defaultProfileId: string
  detectedLayers: string[]
  onUpdateParams: (updater: (prev: CamParams) => CamParams) => void
  onSelectProfile: (profileId: string) => void
  onSaveProfileOverwrite: () => void
  onSaveProfileAs: (name: string) => void
  onDeleteProfile: (profileId: string) => void
  onSetDefaultProfile: (profileId: string) => void
  onOpenToolLibrary: () => void
  onExportBackup: () => void
  onRequestImportBackup: () => void
  onExportNc: () => void
  onPreviewGcode: () => void
}

type NumericOpField =
  | 'toolNumber'
  | 'toolDiameter'
  | 'spindleSpeed'
  | 'feedRate'
  | 'plungeRate'
  | 'finishAllowance'
  | 'leadRadius'
  | 'chamferWidth'
  | 'chamferBottomOffset'
  | 'rampAngle'
  | 'rampDepth'
  | 'depthMaxRoughStep'
  | 'depthFinishCount'
  | 'depthFinishStep'
  | 'multiRoughCount'
  | 'multiRoughSpacing'
  | 'multiFinishCount'
  | 'multiFinishSpacing'
  | 'multiSpringPasses'
  | 'multiRoughDepthInterval'
  | 'multiRoughDepthFinishCount'
  | 'leadLineLength'
  | 'leadArcSweep'
  | 'leadOverlap'

function formatDuration(sec: number): string {
  if (sec < 60) return `${sec} 秒`
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${m} 分 ${s} 秒`
}

export default function ProcessParamsPanel({
  params,
  camResult,
  hasContours,
  tools,
  profiles,
  activeProfileId,
  defaultProfileId,
  detectedLayers,
  onUpdateParams,
  onSelectProfile,
  onSaveProfileOverwrite,
  onSaveProfileAs,
  onDeleteProfile,
  onSetDefaultProfile,
  onOpenToolLibrary,
  onExportBackup,
  onRequestImportBackup,
  onExportNc,
  onPreviewGcode,
}: Props) {
  const [expandedOpIds, setExpandedOpIds] = useState<Record<string, boolean>>({})
  const [showAddOpMenu, setShowAddOpMenu] = useState(false)
  const [showSaveAsInput, setShowSaveAsInput] = useState(false)
  const [newProfileName, setNewProfileName] = useState('')
  const [materialCollapsed, setMaterialCollapsed] = useState(false)

  const activeProfile = useMemo(
    () => profiles.find((p) => p.id === activeProfileId) ?? profiles[0],
    [profiles, activeProfileId]
  )
  const isCurrentDefault = activeProfileId === defaultProfileId

  const sortedTools = useMemo(
    () => [...tools].sort((a, b) => a.toolNumber - b.toolNumber),
    [tools]
  )

  const finalDepth =
    params.material.zZeroMode === 'bottom'
      ? -Math.max(0, params.material.throughCutAllowance)
      : -(params.material.thickness + params.material.throughCutAllowance)

  const opStatsMap = useMemo(() => {
    const map = new Map<
      string,
      { matchedCount: number; passCount: number; timeSec: number; lengthMm: number }
    >()
    for (const op of camResult?.operations ?? []) {
      map.set(op.id, {
        matchedCount: op.matchedCount,
        passCount: op.passes.length,
        timeSec: op.estimatedTimeSec,
        lengthMm: op.estimatedLengthMm,
      })
    }
    return map
  }, [camResult])

  const enabledOpsCount = params.operations.filter((o) => o.enabled).length
  const coolantM7Count = params.operations.filter((o) => o.enabled && o.coolantM7 === true).length
  const coolantM8Count = params.operations.filter(
    (o) => o.enabled && (o.coolantM8 ?? o.coolant ?? params.coolantM8)
  ).length
  const coolantM9Count = params.operations.filter(
    (o) => o.enabled && (o.coolantM9 ?? o.coolant ?? params.coolantM8)
  ).length
  const pauseOpNames = params.operations
    .map((o, idx) => ({ o, idx }))
    .filter(({ o }) => o.enabled && o.pauseBefore)
    .map(({ o, idx }) => `第${idx + 1}步(${o.name})`)

  const updateOperation = (
    opId: string,
    updater: (op: CamOperationConfig) => CamOperationConfig
  ) => {
    onUpdateParams((prev) => ({
      ...prev,
      operations: prev.operations.map((item) => (item.id === opId ? updater(item) : item)),
    }))
  }

  const setOpNum = (opId: string, field: NumericOpField, raw: string) => {
    const trimmed = raw.trim()
    if (trimmed === '') return
    const num = Number(trimmed)
    if (!Number.isFinite(num)) return
    updateOperation(opId, (op) => ({ ...op, [field]: num }))
  }

  const onCutDepthInput = (opId: string, raw: string) => {
    const trimmed = raw.trim()
    if (trimmed === '') {
      updateOperation(opId, (op) => ({ ...op, cutDepthOverride: null }))
      return
    }
    const num = Number(trimmed)
    if (Number.isFinite(num)) {
      updateOperation(opId, (op) => ({ ...op, cutDepthOverride: num }))
    }
  }

  const onSelectorSourceChange = (opId: string, source: GeometrySource) => {
    updateOperation(opId, (op) => {
      let nextKind = op.kind
      if (source === 'holes') nextKind = 'hole-mill'
      else if (source === 'outer') nextKind = op.finishAllowance > 0 ? 'outer-rough' : 'outer-finish'
      else if (source === 'open') nextKind = 'open-engrave'
      return {
        ...op,
        kind: nextKind,
        selector: { ...op.selector, source },
      }
    })
  }

  const applyToolToOperation = (opId: string, toolId: string) => {
    const tool = tools.find((t) => t.id === toolId)
    if (!tool) return
    updateOperation(opId, (op) => {
      const clone: CamOperationConfig = JSON.parse(JSON.stringify(op))
      applyToolConfigToOperation(clone, tool)
      return clone
    })
  }

  const toggleOpExpand = (opId: string) => {
    setExpandedOpIds((prev) => ({ ...prev, [opId]: !prev[opId] }))
  }

  const addOperationFromTool = (tool: ToolDefinition) => {
    const created = createOperationFromTool(tool)
    onUpdateParams((prev) => ({ ...prev, operations: [...prev.operations, created] }))
    setExpandedOpIds((prev) => ({ ...prev, [created.id]: true }))
    setShowAddOpMenu(false)
  }

  const moveOperation = (index: number, delta: -1 | 1) => {
    const target = index + delta
    if (target < 0 || target >= params.operations.length) return
    onUpdateParams((prev) => {
      const arr = [...prev.operations]
      const [item] = arr.splice(index, 1)
      arr.splice(target, 0, item)
      return { ...prev, operations: arr }
    })
  }

  const duplicateOperation = (index: number) => {
    const src = params.operations[index]
    if (!src) return
    const copy: CamOperationConfig = JSON.parse(JSON.stringify(src))
    copy.id = `op-${src.kind}-${Date.now().toString(36)}`
    copy.name = `${src.name} (副本)`
    onUpdateParams((prev) => {
      const arr = [...prev.operations]
      arr.splice(index + 1, 0, copy)
      return { ...prev, operations: arr }
    })
    setExpandedOpIds((prev) => ({ ...prev, [copy.id]: true }))
  }

  const removeOperation = (index: number) => {
    if (params.operations.length <= 1) return
    onUpdateParams((prev) => ({
      ...prev,
      operations: prev.operations.filter((_, idx) => idx !== index),
    }))
  }

  const confirmSaveAs = () => {
    const trimmed = newProfileName.trim()
    if (!trimmed) return
    onSaveProfileAs(trimmed)
    setNewProfileName('')
    setShowSaveAsInput(false)
  }

  const setMaterialNum = (
    field: 'thickness' | 'safeHeight' | 'throughCutAllowance' | 'approachHeight' | 'retractHeight',
    raw: string
  ) => {
    const trimmed = raw.trim()
    if (trimmed === '') return
    const num = Number(trimmed)
    if (!Number.isFinite(num)) return
    onUpdateParams((prev) => ({
      ...prev,
      material: { ...prev.material, [field]: num },
    }))
  }

  return (
    <aside className="acam-params-panel">
      {/* Top Profile / Default Config Bar */}
      <div className="acam-profile-bar">
        <div className="acam-profile-top">
          <span className="acam-profile-title">工艺方案模板</span>
          <div className="acam-profile-mini-actions">
            <button
              type="button"
              className="acam-sync-btn"
              title="从其他电脑导出的 .json 同步包一键导入刀库及全部方案"
              onClick={onRequestImportBackup}
            >
              <FileUp size={13} />
              <span>导入同步</span>
            </button>
            <button
              type="button"
              className="acam-sync-btn"
              title="导出全量配置同步包（含刀库、所有方案及当前参数），拷到别的电脑即可一键导入"
              onClick={onExportBackup}
            >
              <FileDown size={13} />
              <span>导出同步</span>
            </button>
          </div>
        </div>

        <div className="acam-profile-inline-bar">
          <select
            className="acam-profile-select"
            value={activeProfileId}
            aria-label="选择工艺方案"
            onChange={(e) => onSelectProfile(e.target.value)}
          >
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.id === defaultProfileId ? '★ ' : ''}
                {p.name}
                {p.builtIn ? ' (内置)' : ''}
              </option>
            ))}
          </select>

          {activeProfile && !activeProfile.builtIn && (
            <button
              type="button"
              className="acam-pf-btn primary"
              title="保存修改到当前方案"
              onClick={onSaveProfileOverwrite}
            >
              <Save size={14} />
              <span>保存</span>
            </button>
          )}

          <button
            type="button"
            className="acam-pf-btn"
            title="将当前参数另存为新模板"
            onClick={() => setShowSaveAsInput((prev) => !prev)}
          >
            <BookmarkPlus size={14} />
            <span>另存</span>
          </button>

          <button
            type="button"
            className={`acam-pf-btn${isCurrentDefault ? ' starred' : ''}`}
            title={isCurrentDefault ? '每次打开软件自动加载此方案' : '设为默认方案'}
            onClick={() => onSetDefaultProfile(activeProfileId)}
          >
            <Star size={14} />
            <span>{isCurrentDefault ? '默认' : '设默认'}</span>
          </button>

          {activeProfile && !activeProfile.builtIn && (
            <button
              type="button"
              className="acam-pf-btn danger"
              title="删除当前自定义方案"
              onClick={() => onDeleteProfile(activeProfile.id)}
            >
              <Trash2 size={14} />
            </button>
          )}
        </div>

        {showSaveAsInput && (
          <div className="acam-save-as-box">
            <input
              type="text"
              value={newProfileName}
              placeholder="输入方案名，如：3mm亚克力钻石抛光"
              onChange={(e) => setNewProfileName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') confirmSaveAs()
              }}
            />
            <button type="button" className="acam-pf-btn primary" onClick={confirmSaveAs}>
              <Check size={15} />
            </button>
          </div>
        )}
      </div>

      <div className="acam-panel-scroll">
        {/* Dynamic Operation Stack */}
        <section className="acam-ops-section">
          <div className="acam-ops-header">
            <div className="acam-ops-title-left">
              <h3>加工刀序</h3>
              <span className="acam-count-badge acam-mono">{params.operations.length} 道</span>
            </div>
            <div className="acam-ops-header-actions">
              <div className="acam-add-op-wrap">
                <button
                  type="button"
                  className="acam-op-hdr-btn primary"
                  onClick={() => setShowAddOpMenu((prev) => !prev)}
                >
                  <Plus size={15} />
                  <span>加刀序</span>
                </button>
                {showAddOpMenu && (
                  <div className="acam-add-op-menu">
                    {sortedTools.map((tool) => (
                      <button
                        key={tool.id}
                        type="button"
                        className="acam-add-op-item"
                        onClick={() => addOperationFromTool(tool)}
                      >
                        <span className="acam-menu-dot" style={{ background: tool.color }} />
                        <span className="acam-menu-op-name">{tool.name}</span>
                        <span className="acam-menu-op-meta acam-mono">
                          刀位{tool.toolNumber} · Ø{tool.diameter} ·{' '}
                          {tool.millingType === 'chamfer'
                            ? '2D倒角'
                            : tool.millingType === 'ramp'
                              ? '斜插'
                              : '2D'}
                        </span>
                      </button>
                    ))}
                    <div className="acam-menu-divider" />
                    <button
                      type="button"
                      className="acam-add-op-item manage-item"
                      onClick={() => {
                        setShowAddOpMenu(false)
                        onOpenToolLibrary()
                      }}
                    >
                      <Wrench size={14} />
                      <span>打开刀库管理（修改各把刀固定参数）</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>

          <div className="acam-op-stack">
            {params.operations.map((op, idx) => {
              const expanded = Boolean(expandedOpIds[op.id])
              const stats = opStatsMap.get(op.id)
              return (
                <div
                  key={op.id}
                  className={`acam-op-card${!op.enabled ? ' disabled' : ''}`}
                  style={{ borderLeftColor: op.color }}
                >
                  <div className="acam-op-card-head" onClick={() => toggleOpExpand(op.id)}>
                    <div className="acam-op-head-left">
                      {expanded ? (
                        <ChevronDown size={16} className="acam-chev" />
                      ) : (
                        <ChevronRight size={16} className="acam-chev" />
                      )}
                      <span className="acam-step-pill" style={{ background: op.color }}>
                        第{idx + 1}步
                      </span>
                      <span className="acam-op-name">{op.name}</span>
                      <span className="acam-tool-tag acam-mono">刀位 {op.toolNumber}</span>
                      <span className="acam-op-sub acam-mono">
                        Ø{op.toolDiameter}
                        {stats ? ` · 切${stats.matchedCount}处 · ${stats.timeSec}s` : ''}
                      </span>
                    </div>

                    <div
                      className="acam-op-head-right"
                      onClick={(event) => event.stopPropagation()}
                    >
                      <button
                        type="button"
                        className="acam-op-mini-btn"
                        title="往前调顺序"
                        disabled={idx === 0}
                        onClick={() => moveOperation(idx, -1)}
                      >
                        <ArrowUp size={14} />
                      </button>
                      <button
                        type="button"
                        className="acam-op-mini-btn"
                        title="往后调顺序"
                        disabled={idx === params.operations.length - 1}
                        onClick={() => moveOperation(idx, 1)}
                      >
                        <ArrowDown size={14} />
                      </button>
                      <label className="acam-switch" title="开启或关闭这道工序">
                        <input
                          type="checkbox"
                          checked={op.enabled}
                          onChange={(e) =>
                            updateOperation(op.id, (cur) => ({ ...cur, enabled: e.target.checked }))
                          }
                        />
                        <span className="acam-slider" />
                      </label>
                    </div>
                  </div>

                  {expanded && (
                    <div className="acam-op-card-body">
                      <div className="acam-field-grid acam-cols-3">
                        <label className="acam-field">
                          <span>
                            工序名称 <em className="acam-sub-tag">写进注释</em>
                          </span>
                          <input
                            type="text"
                            value={op.name}
                            onChange={(e) =>
                              updateOperation(op.id, (cur) => ({ ...cur, name: e.target.value }))
                            }
                          />
                        </label>

                        <label className="acam-field">
                          <span>
                            刀库选刀 <em className="acam-sub-tag">全套带入</em>
                          </span>
                          <select
                            value={op.toolId}
                            onChange={(e) => applyToolToOperation(op.id, e.target.value)}
                          >
                            {sortedTools.map((t) => (
                              <option key={t.id} value={t.id}>
                                刀位{t.toolNumber} · {t.name} (Ø{t.diameter})
                              </option>
                            ))}
                          </select>
                        </label>

                        <label className="acam-field">
                          <span>
                            外形铣削 <em className="acam-sub-tag">2D/倒角/斜插</em>
                          </span>
                          <select
                            value={op.millingType ?? '2d'}
                            onChange={(e) =>
                              updateOperation(op.id, (cur) => ({
                                ...cur,
                                millingType: e.target.value as '2d' | 'chamfer' | 'ramp',
                              }))
                            }
                          >
                            <option value="2d">2D</option>
                            <option value="chamfer">2D 倒角</option>
                            <option value="ramp">斜插</option>
                          </select>
                        </label>

                        {op.millingType === 'chamfer' && (
                          <label className="acam-field">
                            <span>
                              倒角宽 / 底偏 <em className="acam-sub-tag">mm</em>
                            </span>
                            <div className="acam-dual-input">
                              <input
                                type="number"
                                step="any"
                                placeholder="倒角宽"
                                value={op.chamferWidth ?? 0.5}
                                onChange={(e) => setOpNum(op.id, 'chamferWidth', e.target.value)}
                              />
                              <input
                                type="number"
                                step="any"
                                placeholder="底偏移"
                                value={op.chamferBottomOffset ?? 0.5}
                                onChange={(e) =>
                                  setOpNum(op.id, 'chamferBottomOffset', e.target.value)
                                }
                              />
                            </div>
                          </label>
                        )}

                        {op.millingType === 'ramp' && (
                          <>
                            <label className="acam-field">
                              <span>斜插方式</span>
                              <select
                                value={op.rampMethod ?? 'angle'}
                                onChange={(e) =>
                                  updateOperation(op.id, (cur) => ({
                                    ...cur,
                                    rampMethod: e.target.value as 'angle' | 'depth' | 'plunge',
                                  }))
                                }
                              >
                                <option value="angle">角度</option>
                                <option value="depth">深度</option>
                                <option value="plunge">垂直进刀</option>
                              </select>
                            </label>

                            {(op.rampMethod ?? 'angle') === 'angle' ? (
                              <label className="acam-field">
                                <span>
                                  斜插角度 <em className="acam-sub-tag">度(°)</em>
                                </span>
                                <input
                                  type="number"
                                  step="any"
                                  value={op.rampAngle ?? 3}
                                  onChange={(e) => setOpNum(op.id, 'rampAngle', e.target.value)}
                                />
                              </label>
                            ) : (
                              <label className="acam-field">
                                <span>
                                  斜插深度 <em className="acam-sub-tag">mm</em>
                                </span>
                                <input
                                  type="number"
                                  step="any"
                                  value={op.rampDepth ?? 1}
                                  onChange={(e) => setOpNum(op.id, 'rampDepth', e.target.value)}
                                />
                              </label>
                            )}
                          </>
                        )}

                        <label className="acam-field">
                          <span>
                            补正方向 <em className="acam-sub-tag">左/右</em>
                          </span>
                          <select
                            value={op.compensationDirection ?? 'left'}
                            onChange={(e) =>
                              updateOperation(op.id, (cur) => ({
                                ...cur,
                                compensationDirection: e.target.value as 'left' | 'right' | 'off',
                              }))
                            }
                          >
                            <option value="left">左补正</option>
                            <option value="right">右补正</option>
                            <option value="off">关闭(压线)</option>
                          </select>
                        </label>

                        <label className="acam-field">
                          <span>
                            主轴方向 <em className="acam-sub-tag">M3/M4</em>
                          </span>
                          <select
                            value={op.spindleDirection ?? 'cw'}
                            onChange={(e) =>
                              updateOperation(op.id, (cur) => ({
                                ...cur,
                                spindleDirection: e.target.value as 'cw' | 'ccw',
                              }))
                            }
                          >
                            <option value="cw">正转 M3</option>
                            <option value="ccw">反转 M4</option>
                          </select>
                        </label>

                        <label className="acam-field">
                          <span>
                            机台刀位 / 刀粗 <em className="acam-sub-tag">几号刀/直径</em>
                          </span>
                          <div className="acam-dual-input">
                            <input
                              type="number"
                              step="any"
                              value={op.toolNumber}
                              onChange={(e) => setOpNum(op.id, 'toolNumber', e.target.value)}
                            />
                            <input
                              type="number"
                              step="any"
                              value={op.toolDiameter}
                              onChange={(e) => setOpNum(op.id, 'toolDiameter', e.target.value)}
                            />
                          </div>
                        </label>

                        <label className="acam-field">
                          <span>
                            主轴转速 <em className="acam-sub-tag">转/分</em>
                          </span>
                          <input
                            type="number"
                            step="any"
                            value={op.spindleSpeed}
                            onChange={(e) => setOpNum(op.id, 'spindleSpeed', e.target.value)}
                          />
                        </label>

                        <label className="acam-field">
                          <span>
                            走刀 / 下刀 <em className="acam-sub-tag">横切/下扎</em>
                          </span>
                          <div className="acam-dual-input">
                            <input
                              type="number"
                              step="any"
                              value={op.feedRate}
                              onChange={(e) => setOpNum(op.id, 'feedRate', e.target.value)}
                            />
                            <input
                              type="number"
                              step="any"
                              value={op.plungeRate}
                              onChange={(e) => setOpNum(op.id, 'plungeRate', e.target.value)}
                            />
                          </div>
                        </label>

                        <label className="acam-field">
                          <span>
                            指定切深 <em className="acam-sub-tag">空=切穿</em>
                          </span>
                          <input
                            type="number"
                            step="any"
                            placeholder="切穿"
                            value={op.cutDepthOverride ?? ''}
                            onChange={(e) => onCutDepthInput(op.id, e.target.value)}
                          />
                        </label>

                        {op.kind !== 'point-drill' && op.kind !== 'open-engrave' && (
                          <>
                            {op.kind !== 'outer-finish' && (
                              <label className="acam-field">
                                <span>
                                  抛光余量 <em className="acam-sub-tag">留给钻石刀</em>
                                </span>
                                <input
                                  type="number"
                                  step="any"
                                  value={op.finishAllowance}
                                  onChange={(e) =>
                                    setOpNum(op.id, 'finishAllowance', e.target.value)
                                  }
                                />
                              </label>
                            )}

                            <label className="acam-field span-2">
                              <span>
                                进退刀 直线 / 圆弧R / 角度° <em className="acam-sub-tag">0关</em>
                              </span>
                              <div className="acam-tri-input">
                                <input
                                  type="number"
                                  step="any"
                                  placeholder="直线"
                                  title="进退刀切入/切出直线长度 (mm)"
                                  value={op.leadLineLength ?? op.leadRadius}
                                  onChange={(e) =>
                                    setOpNum(op.id, 'leadLineLength', e.target.value)
                                  }
                                />
                                <input
                                  type="number"
                                  step="any"
                                  placeholder="圆弧R"
                                  title="进退刀圆弧半径 R (mm)"
                                  value={op.leadRadius}
                                  onChange={(e) => setOpNum(op.id, 'leadRadius', e.target.value)}
                                />
                                <input
                                  type="number"
                                  step="any"
                                  placeholder="角度90°"
                                  title="进退刀圆弧扫描角度 (°)"
                                  value={op.leadArcSweep ?? 90}
                                  onChange={(e) => setOpNum(op.id, 'leadArcSweep', e.target.value)}
                                />
                              </div>
                            </label>

                            <label className="acam-field">
                              <span>
                                重叠量 <em className="acam-sub-tag">mm 消接刀痕</em>
                              </span>
                              <input
                                type="number"
                                step="any"
                                placeholder="0"
                                value={op.leadOverlap ?? 0}
                                onChange={(e) => setOpNum(op.id, 'leadOverlap', e.target.value)}
                              />
                            </label>

                            <label className="acam-field">
                              <span>
                                走刀方向 <em className="acam-sub-tag">默认逆时针G2进刀</em>
                              </span>
                              <select
                                value={op.cutDirection}
                                onChange={(e) =>
                                  updateOperation(op.id, (cur) => ({
                                    ...cur,
                                    cutDirection: e.target.value as 'inherit' | CutDirection,
                                  }))
                                }
                              >
                                <option value="inherit">
                                  跟随全局({params.cutDirection === 'cw' ? '顺时针' : '逆时针'})
                                </option>
                                <option value="cw">顺时针 (CW)</option>
                                <option value="ccw">逆时针 (CCW)</option>
                              </select>
                            </label>
                          </>
                        )}
                      </div>

                      {/* 轴向分层切削 (Depth Cuts) */}
                      <div className="acam-depth-cuts-card">
                        <div className="acam-dc-head-row">
                          <label className="acam-flag-chk">
                            <input
                              type="checkbox"
                              checked={op.depthCutsEnabled ?? false}
                              onChange={(e) =>
                                updateOperation(op.id, (cur) => ({
                                  ...cur,
                                  depthCutsEnabled: e.target.checked,
                                }))
                              }
                            />
                            <span>
                              轴向分层切削 <em className="acam-sub-tag">不勾选则一刀切到底</em>
                            </span>
                          </label>

                          {op.depthCutsEnabled && (
                            <label className="acam-flag-chk">
                              <input
                                type="checkbox"
                                checked={op.depthKeepToolDown ?? false}
                                onChange={(e) =>
                                  updateOperation(op.id, (cur) => ({
                                    ...cur,
                                    depthKeepToolDown: e.target.checked,
                                  }))
                                }
                              />
                              <span>不提刀</span>
                            </label>
                          )}
                        </div>

                        {op.depthCutsEnabled && (
                          <div className="acam-field-grid acam-cols-3 acam-depth-cuts-inner">
                            <label className="acam-field">
                              <span>
                                最大粗切步进量 <em className="acam-sub-tag">mm</em>
                              </span>
                              <input
                                type="number"
                                step="any"
                                value={op.depthMaxRoughStep ?? 2.0}
                                onChange={(e) =>
                                  setOpNum(op.id, 'depthMaxRoughStep', e.target.value)
                                }
                              />
                            </label>

                            <label className="acam-field">
                              <span>精加工 · 次数</span>
                              <input
                                type="number"
                                step="any"
                                value={op.depthFinishCount ?? 0}
                                onChange={(e) =>
                                  setOpNum(op.id, 'depthFinishCount', e.target.value)
                                }
                              />
                            </label>

                            <label className="acam-field">
                              <span>
                                精加工 · 步进 <em className="acam-sub-tag">mm</em>
                              </span>
                              <input
                                type="number"
                                step="any"
                                value={op.depthFinishStep ?? 1.0}
                                onChange={(e) =>
                                  setOpNum(op.id, 'depthFinishStep', e.target.value)
                                }
                              />
                            </label>

                            <div className="acam-field">
                              <span>轴向分层排序</span>
                              <div className="acam-seg-toggle">
                                <button
                                  type="button"
                                  className={
                                    (op.depthCutOrder ?? 'by-contour') === 'by-contour'
                                      ? 'active'
                                      : ''
                                  }
                                  onClick={() =>
                                    updateOperation(op.id, (cur) => ({
                                      ...cur,
                                      depthCutOrder: 'by-contour',
                                    }))
                                  }
                                >
                                  依照外形
                                </button>
                                <button
                                  type="button"
                                  className={op.depthCutOrder === 'by-depth' ? 'active' : ''}
                                  onClick={() =>
                                    updateOperation(op.id, (cur) => ({
                                      ...cur,
                                      depthCutOrder: 'by-depth',
                                    }))
                                  }
                                >
                                  依照深度
                                </button>
                              </div>
                            </div>

                            <div className="acam-field">
                              <span>轴向分层方向</span>
                              <div className="acam-seg-toggle">
                                <button
                                  type="button"
                                  className={
                                    (op.depthCutDirection ?? 'step-down') === 'step-down'
                                      ? 'active'
                                      : ''
                                  }
                                  onClick={() =>
                                    updateOperation(op.id, (cur) => ({
                                      ...cur,
                                      depthCutDirection: 'step-down',
                                    }))
                                  }
                                >
                                  下切
                                </button>
                                <button
                                  type="button"
                                  className={
                                    op.depthCutDirection === 'step-by-value' ? 'active' : ''
                                  }
                                  onClick={() =>
                                    updateOperation(op.id, (cur) => ({
                                      ...cur,
                                      depthCutDirection: 'step-by-value',
                                    }))
                                  }
                                >
                                  步进量
                                </button>
                              </div>
                            </div>
                          </div>
                        )}
                      </div>

                      {/* 径向分层切削 (Multi Passes) */}
                      <div className="acam-depth-cuts-card">
                        <div className="acam-dc-head-row">
                          <label className="acam-flag-chk">
                            <input
                              type="checkbox"
                              checked={op.multiPassesEnabled ?? false}
                              onChange={(e) =>
                                updateOperation(op.id, (cur) => ({
                                  ...cur,
                                  multiPassesEnabled: e.target.checked,
                                }))
                              }
                            />
                            <span>
                              径向分层切削{' '}
                              <em className="acam-sub-tag">水平侧壁分多圈，不勾选则单圈</em>
                            </span>
                          </label>

                          {op.multiPassesEnabled && (
                            <label className="acam-flag-chk">
                              <input
                                type="checkbox"
                                checked={op.multiKeepToolDown ?? false}
                                onChange={(e) =>
                                  updateOperation(op.id, (cur) => ({
                                    ...cur,
                                    multiKeepToolDown: e.target.checked,
                                  }))
                                }
                              />
                              <span>不提刀</span>
                            </label>
                          )}
                        </div>

                        {op.multiPassesEnabled && (
                          <div className="acam-field-grid acam-cols-3 acam-depth-cuts-inner">
                            <label className="acam-field">
                              <span>粗切 · 次数 / 间距</span>
                              <div className="acam-dual-input">
                                <input
                                  type="number"
                                  step="any"
                                  placeholder="次数"
                                  value={op.multiRoughCount ?? 1}
                                  onChange={(e) =>
                                    setOpNum(op.id, 'multiRoughCount', e.target.value)
                                  }
                                />
                                <input
                                  type="number"
                                  step="any"
                                  placeholder="间距"
                                  value={op.multiRoughSpacing ?? 5.0}
                                  onChange={(e) =>
                                    setOpNum(op.id, 'multiRoughSpacing', e.target.value)
                                  }
                                />
                              </div>
                            </label>

                            <label className="acam-field">
                              <span>精加工 · 次数 / 间距</span>
                              <div className="acam-dual-input">
                                <input
                                  type="number"
                                  step="any"
                                  placeholder="次数"
                                  value={op.multiFinishCount ?? 0}
                                  onChange={(e) =>
                                    setOpNum(op.id, 'multiFinishCount', e.target.value)
                                  }
                                />
                                <input
                                  type="number"
                                  step="any"
                                  placeholder="间距"
                                  value={op.multiFinishSpacing ?? 0.5}
                                  onChange={(e) =>
                                    setOpNum(op.id, 'multiFinishSpacing', e.target.value)
                                  }
                                />
                              </div>
                            </label>

                            <label className="acam-field">
                              <span>弹簧走刀</span>
                              <input
                                type="number"
                                step="any"
                                value={op.multiSpringPasses ?? 0}
                                onChange={(e) =>
                                  setOpNum(op.id, 'multiSpringPasses', e.target.value)
                                }
                              />
                            </label>

                            <label className="acam-field">
                              <span>精车路径</span>
                              <select
                                value={op.multiFinishDepthMode ?? 'all-depths'}
                                onChange={(e) =>
                                  updateOperation(op.id, (cur) => ({
                                    ...cur,
                                    multiFinishDepthMode: e.target.value as MultiFinishDepthMode,
                                  }))
                                }
                              >
                                <option value="all-depths">所有深度</option>
                                <option value="final-depth">最终深度</option>
                                <option value="by-rough-depth">依照粗车轴向分层切削定义</option>
                              </select>
                            </label>

                            <div className="acam-field">
                              <span>径向分层顺序</span>
                              <div className="acam-seg-toggle">
                                <button
                                  type="button"
                                  className={
                                    (op.multiPassOrder ?? 'by-contour') === 'by-contour'
                                      ? 'active'
                                      : ''
                                  }
                                  onClick={() =>
                                    updateOperation(op.id, (cur) => ({
                                      ...cur,
                                      multiPassOrder: 'by-contour',
                                    }))
                                  }
                                >
                                  依照外形
                                </button>
                                <button
                                  type="button"
                                  className={op.multiPassOrder === 'by-pass' ? 'active' : ''}
                                  onClick={() =>
                                    updateOperation(op.id, (cur) => ({
                                      ...cur,
                                      multiPassOrder: 'by-pass',
                                    }))
                                  }
                                >
                                  依据路径
                                </button>
                              </div>
                            </div>

                            <div className="acam-field">
                              <span>粗加工方向</span>
                              <div className="acam-seg-toggle">
                                <button
                                  type="button"
                                  className={
                                    (op.multiRoughDirection ?? 'one-way') === 'one-way'
                                      ? 'active'
                                      : ''
                                  }
                                  onClick={() =>
                                    updateOperation(op.id, (cur) => ({
                                      ...cur,
                                      multiRoughDirection: 'one-way',
                                    }))
                                  }
                                >
                                  单向
                                </button>
                                <button
                                  type="button"
                                  className={op.multiRoughDirection === 'zig-zag' ? 'active' : ''}
                                  onClick={() =>
                                    updateOperation(op.id, (cur) => ({
                                      ...cur,
                                      multiRoughDirection: 'zig-zag',
                                    }))
                                  }
                                >
                                  双向
                                </button>
                              </div>
                            </div>

                            <div
                              className={`acam-rough-depth-rule-box${
                                (op.multiFinishDepthMode ?? 'all-depths') !== 'by-rough-depth'
                                  ? ' disabled'
                                  : ''
                              }`}
                            >
                              <label className="acam-rule-radio-row">
                                <input
                                  type="radio"
                                  name={`mp-rule-${op.id}`}
                                  disabled={
                                    (op.multiFinishDepthMode ?? 'all-depths') !== 'by-rough-depth'
                                  }
                                  checked={
                                    (op.multiRoughDepthRule ?? 'every-n-cuts') === 'every-n-cuts'
                                  }
                                  onChange={() =>
                                    updateOperation(op.id, (cur) => ({
                                      ...cur,
                                      multiRoughDepthRule: 'every-n-cuts',
                                    }))
                                  }
                                />
                                <span>每层切削次数</span>
                                <input
                                  type="number"
                                  step="any"
                                  className="acam-rule-num-input"
                                  disabled={
                                    (op.multiFinishDepthMode ?? 'all-depths') !==
                                      'by-rough-depth' ||
                                    (op.multiRoughDepthRule ?? 'every-n-cuts') !== 'every-n-cuts'
                                  }
                                  value={op.multiRoughDepthInterval ?? 1}
                                  onChange={(e) =>
                                    setOpNum(op.id, 'multiRoughDepthInterval', e.target.value)
                                  }
                                />
                              </label>
                              <label className="acam-rule-radio-row">
                                <input
                                  type="radio"
                                  name={`mp-rule-${op.id}`}
                                  disabled={
                                    (op.multiFinishDepthMode ?? 'all-depths') !== 'by-rough-depth'
                                  }
                                  checked={op.multiRoughDepthRule === 'finish-per-depth'}
                                  onChange={() =>
                                    updateOperation(op.id, (cur) => ({
                                      ...cur,
                                      multiRoughDepthRule: 'finish-per-depth',
                                    }))
                                  }
                                />
                                <span>每层精修次数</span>
                                <input
                                  type="number"
                                  step="any"
                                  className="acam-rule-num-input"
                                  disabled={
                                    (op.multiFinishDepthMode ?? 'all-depths') !==
                                      'by-rough-depth' ||
                                    op.multiRoughDepthRule !== 'finish-per-depth'
                                  }
                                  value={op.multiRoughDepthFinishCount ?? 1}
                                  onChange={(e) =>
                                    setOpNum(op.id, 'multiRoughDepthFinishCount', e.target.value)
                                  }
                                />
                              </label>
                            </div>

                            <label className="acam-flag-chk span-3">
                              <input
                                type="checkbox"
                                checked={op.multiApplyAllFinish ?? true}
                                onChange={(e) =>
                                  updateOperation(op.id, (cur) => ({
                                    ...cur,
                                    multiApplyAllFinish: e.target.checked,
                                  }))
                                }
                              />
                              <span>应用于所有精车路径</span>
                            </label>
                          </div>
                        )}
                      </div>

                      {/* Smart Geometry Auto-Matching Rule */}
                      <div className="acam-selector-box">
                        <div className="acam-field-grid acam-cols-2">
                          <label className="acam-field">
                            <span>
                              自动挑图形 <em className="acam-sub-tag">免手选</em>
                            </span>
                            <select
                              value={op.selector.source}
                              onChange={(e) =>
                                onSelectorSourceChange(op.id, e.target.value as GeometrySource)
                              }
                            >
                              <option value="auto">自动识别</option>
                              <option value="outer">只切外形</option>
                              <option value="holes">只切内孔</option>
                              <option value="open">只切刻线</option>
                              <option value="all-closed">全部闭合</option>
                            </select>
                          </label>

                          <label className="acam-field">
                            <span>
                              图形形状 <em className="acam-sub-tag">混排自动区分</em>
                            </span>
                            <select
                              value={op.selector.shapeFilter ?? 'all'}
                              onChange={(e) =>
                                updateOperation(op.id, (cur) => ({
                                  ...cur,
                                  selector: {
                                    ...cur.selector,
                                    shapeFilter: e.target.value as GeometryShapeFilter,
                                  },
                                }))
                              }
                            >
                              <option value="all">全部形状</option>
                              <option value="circle">仅圆孔 (挂孔/圆窗)</option>
                              <option value="slot">仅长条卡槽 (底座槽)</option>
                              <option value="other">仅异形内腔</option>
                            </select>
                          </label>

                          <label className="acam-field">
                            <span>
                              图层筛选 <em className="acam-sub-tag">空=全切</em>
                            </span>
                            <input
                              type="text"
                              list={`acam-layers-list-${op.id}`}
                              placeholder="留空全切"
                              value={op.selector.layerFilter}
                              onChange={(e) =>
                                updateOperation(op.id, (cur) => ({
                                  ...cur,
                                  selector: { ...cur.selector, layerFilter: e.target.value },
                                }))
                              }
                            />
                            <datalist id={`acam-layers-list-${op.id}`}>
                              {detectedLayers.map((ly) => (
                                <option key={ly} value={ly} />
                              ))}
                            </datalist>
                          </label>

                          <label className="acam-field">
                            <span>
                              图形大小 <em className="acam-sub-tag">0=不限</em>
                            </span>
                            <div className="acam-dual-input">
                              <input
                                type="number"
                                step="any"
                                placeholder="最小"
                                value={op.selector.minSize}
                                onChange={(e) => {
                                  const num = Number(e.target.value)
                                  if (!Number.isFinite(num)) return
                                  updateOperation(op.id, (cur) => ({
                                    ...cur,
                                    selector: { ...cur.selector, minSize: num },
                                  }))
                                }}
                              />
                              <input
                                type="number"
                                step="any"
                                placeholder="最大"
                                value={op.selector.maxSize}
                                onChange={(e) => {
                                  const num = Number(e.target.value)
                                  if (!Number.isFinite(num)) return
                                  updateOperation(op.id, (cur) => ({
                                    ...cur,
                                    selector: { ...cur.selector, maxSize: num },
                                  }))
                                }}
                              />
                            </div>
                          </label>
                        </div>
                      </div>

                      {/* Op Flags & Footer Actions */}
                      <div className="acam-op-flags-row">
                        <div className="acam-op-flags-left">
                          <label
                            className="acam-flag-chk"
                            title="切前输出 M7 打开喷雾/吹气 (Mist)"
                          >
                            <input
                              type="checkbox"
                              checked={op.coolantM7 ?? false}
                              onChange={(e) =>
                                updateOperation(op.id, (cur) => ({
                                  ...cur,
                                  coolantM7: e.target.checked,
                                }))
                              }
                            />
                            <span>吹气/喷雾 (M7)</span>
                          </label>
                          <label
                            className="acam-flag-chk"
                            title="切前输出 M8 打开喷水/冷却液 (Flood)"
                          >
                            <input
                              type="checkbox"
                              checked={op.coolantM8 ?? op.coolant ?? params.coolantM8}
                              onChange={(e) =>
                                updateOperation(op.id, (cur) => ({
                                  ...cur,
                                  coolantM8: e.target.checked,
                                }))
                              }
                            />
                            <span>喷水/冷却 (M8)</span>
                          </label>
                          <label className="acam-flag-chk" title="切完抬刀输出 M9 关闭冷却">
                            <input
                              type="checkbox"
                              checked={op.coolantM9 ?? op.coolant ?? params.coolantM8}
                              onChange={(e) =>
                                updateOperation(op.id, (cur) => ({
                                  ...cur,
                                  coolantM9: e.target.checked,
                                }))
                              }
                            />
                            <span>关闭冷却 (M9)</span>
                          </label>
                          <label
                            className="acam-flag-chk"
                            title="换上这把刀先停机等检查，确认后再按启动"
                          >
                            <input
                              type="checkbox"
                              checked={op.pauseBefore}
                              onChange={(e) =>
                                updateOperation(op.id, (cur) => ({
                                  ...cur,
                                  pauseBefore: e.target.checked,
                                }))
                              }
                            />
                            <span>换刀暂停 (M00)</span>
                          </label>
                        </div>
                        <div className="acam-op-foot-btns">
                          <button
                            type="button"
                            className="acam-op-mini-btn"
                            title="复制工序"
                            onClick={() => duplicateOperation(idx)}
                          >
                            <Copy size={14} />
                          </button>
                          <button
                            type="button"
                            className="acam-op-mini-btn danger"
                            title="删除工序"
                            disabled={params.operations.length <= 1}
                            onClick={() => removeOperation(idx)}
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </section>

        {/* Material & Linking Parameters */}
        <section className="acam-param-card">
          <div
            className="acam-card-head clickable"
            onClick={() => setMaterialCollapsed((prev) => !prev)}
          >
            <div className="acam-card-head-left">
              {materialCollapsed ? (
                <ChevronRight size={16} className="acam-icon-slate" />
              ) : (
                <ChevronDown size={16} className="acam-icon-slate" />
              )}
              <Layers size={16} className="acam-icon-slate" />
              <h3>板材与连接参数</h3>
            </div>
            <span className="acam-calc-badge acam-mono">深度 Z {finalDepth.toFixed(2)}</span>
          </div>

          {!materialCollapsed && (
            <>
              <div className="acam-toggle-grid">
                <div className="acam-tg-item">
                  <div className="acam-tg-label-col">
                    <span className="acam-row-label">对刀零点</span>
                    <em className="acam-sub-tag">垫板=切Z0不伤台</em>
                  </div>
                  <div className="acam-mini-seg">
                    <button
                      type="button"
                      className={params.material.zZeroMode === 'top' ? 'active' : ''}
                      onClick={() =>
                        onUpdateParams((prev) => ({
                          ...prev,
                          material: { ...prev.material, zZeroMode: 'top' },
                        }))
                      }
                    >
                      板顶面
                    </button>
                    <button
                      type="button"
                      className={params.material.zZeroMode === 'bottom' ? 'active' : ''}
                      onClick={() =>
                        onUpdateParams((prev) => ({
                          ...prev,
                          material: { ...prev.material, zZeroMode: 'bottom' },
                        }))
                      }
                    >
                      垫板底面
                    </button>
                  </div>
                </div>

                <div className="acam-tg-item">
                  <div className="acam-tg-label-col">
                    <span className="acam-row-label">走刀方向</span>
                    <em className="acam-sub-tag">亚克力常用逆时针(G2进刀)</em>
                  </div>
                  <div className="acam-mini-seg">
                    <button
                      type="button"
                      className={params.cutDirection === 'cw' ? 'active' : ''}
                      onClick={() =>
                        onUpdateParams((prev) => ({ ...prev, cutDirection: 'cw' }))
                      }
                    >
                      顺时针
                    </button>
                    <button
                      type="button"
                      className={params.cutDirection === 'ccw' ? 'active' : ''}
                      onClick={() =>
                        onUpdateParams((prev) => ({ ...prev, cutDirection: 'ccw' }))
                      }
                    >
                      逆时针
                    </button>
                  </div>
                </div>

                <div className="acam-tg-item">
                  <div className="acam-tg-label-col">
                    <span className="acam-row-label">整板大框</span>
                    <em className="acam-sub-tag">不切最外圈废框</em>
                  </div>
                  <div className="acam-mini-seg">
                    <button
                      type="button"
                      className={params.frameMode === 'auto' ? 'active' : ''}
                      onClick={() =>
                        onUpdateParams((prev) => ({ ...prev, frameMode: 'auto' }))
                      }
                    >
                      自动忽略
                    </button>
                    <button
                      type="button"
                      className={params.frameMode === 'keep' ? 'active' : ''}
                      onClick={() =>
                        onUpdateParams((prev) => ({ ...prev, frameMode: 'keep' }))
                      }
                    >
                      一起切
                    </button>
                  </div>
                </div>

                <div className="acam-tg-item">
                  <div className="acam-tg-label-col">
                    <span className="acam-row-label">跳过定位点</span>
                    <em className="acam-sub-tag">不切Mark小圆点</em>
                  </div>
                  <div className="acam-inline-num-wrap">
                    <input
                      type="number"
                      step="any"
                      className="acam-inline-num"
                      value={params.minOuterPartSize}
                      onChange={(e) => {
                        const num = Number(e.target.value)
                        if (Number.isFinite(num)) {
                          onUpdateParams((prev) => ({ ...prev, minOuterPartSize: num }))
                        }
                      }}
                    />
                    <span className="acam-unit-label">mm下</span>
                  </div>
                </div>
              </div>

              <div
                className={`acam-field-grid acam-mt-8 ${
                  params.postDialect === 'fanuc-mcam' ? 'acam-cols-5' : 'acam-cols-3'
                }`}
              >
                <label className="acam-field">
                  <span>
                    毛坯顶部 <em className="acam-sub-tag">板厚</em>
                  </span>
                  <input
                    type="number"
                    step="any"
                    value={params.material.thickness}
                    onChange={(e) => setMaterialNum('thickness', e.target.value)}
                  />
                </label>
                <label className="acam-field">
                  <span>
                    安全高度 <em className="acam-sub-tag">防撞</em>
                  </span>
                  <input
                    type="number"
                    step="any"
                    value={params.material.safeHeight}
                    onChange={(e) => setMaterialNum('safeHeight', e.target.value)}
                  />
                </label>
                <label className="acam-field">
                  <span>
                    过切深度 <em className="acam-sub-tag">底填0</em>
                  </span>
                  <input
                    type="number"
                    step="any"
                    value={params.material.throughCutAllowance}
                    onChange={(e) => setMaterialNum('throughCutAllowance', e.target.value)}
                  />
                </label>
                {params.postDialect === 'fanuc-mcam' && (
                  <>
                    <label className="acam-field">
                      <span>
                        进给平面 <em className="acam-sub-tag">G1起点</em>
                      </span>
                      <input
                        type="number"
                        step="any"
                        value={params.material.approachHeight}
                        onChange={(e) => setMaterialNum('approachHeight', e.target.value)}
                      />
                    </label>
                    <label className="acam-field">
                      <span>
                        提刀高度 <em className="acam-sub-tag">增量+6mm</em>
                      </span>
                      <input
                        type="number"
                        step="any"
                        value={params.material.retractHeight}
                        onChange={(e) => setMaterialNum('retractHeight', e.target.value)}
                      />
                    </label>
                  </>
                )}
              </div>
            </>
          )}
        </section>

        {/* Machine Instruction Summary Notice */}
        <div className="acam-auto-note">
          <div className="acam-note-title">
            <AlertTriangle size={17} className="acam-note-ic" />
            <span>NC 程序已自动写入机床指令（每把刀均可在刀库或展开项单独勾选）</span>
          </div>
          <div className="acam-note-badges">
            {pauseOpNames.length > 0 && (
              <span className="acam-note-pill warn">
                换刀暂停 M00：{pauseOpNames.join('、')}（停机检查后再按启动）
              </span>
            )}
            {coolantM7Count > 0 && (
              <span className="acam-note-pill info">
                M7喷雾/吹气：{coolantM7Count}/{enabledOpsCount}步
              </span>
            )}
            <span className={`acam-note-pill ${coolantM8Count > 0 ? 'info' : 'off'}`}>
              M8喷水/冷却：{coolantM8Count}/{enabledOpsCount}步
            </span>
            <span className={`acam-note-pill ${coolantM9Count > 0 ? 'info' : 'off'}`}>
              M9关冷却：{coolantM9Count}/{enabledOpsCount}步
            </span>
            <span className="acam-note-pill ok">自动最短走刀 + 圆弧精简</span>
          </div>
        </div>
      </div>

      {/* Sticky Export Footer */}
      <div className="acam-panel-footer">
        {camResult && (
          <div className="acam-summary-row acam-mono">
            <span>
              总切削路程：<strong>{camResult.totalLengthMm.toFixed(0)} mm</strong>
            </span>
            <span>
              预计用时：<strong>{formatDuration(camResult.totalTimeSec)}</strong>
            </span>
          </div>
        )}
        <div className="acam-footer-actions">
          <button
            type="button"
            className="acam-btn-secondary"
            disabled={!hasContours}
            onClick={onPreviewGcode}
          >
            <Code2 size={16} />
            <span>查看 NC 代码</span>
          </button>
          <button
            type="button"
            className="acam-btn-primary"
            disabled={!hasContours}
            onClick={onExportNc}
          >
            <Download size={16} />
            <span>{params.exportMode === 'manual-zip' ? '一键打包 .zip' : '一键导出 .NC'}</span>
          </button>
        </div>
      </div>
    </aside>
  )
}

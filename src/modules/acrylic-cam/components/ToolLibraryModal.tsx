import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { Copy, Plus, RotateCcw, Trash2, Wrench, X } from 'lucide-react'
import {
  createDefaultToolLibrary,
  type CompensationDirection,
  type DepthCutDirection,
  type DepthCutOrder,
  type MillingType,
  type MultiFinishDepthMode,
  type MultiPassOrder,
  type MultiRoughDepthRule,
  type MultiRoughDirection,
  type RampMethod,
  type SpindleDirection,
  type ToolDefinition,
} from '../cam'

type Props = {
  open: boolean
  tools: ToolDefinition[]
  onClose: () => void
  onChangeTools: (tools: ToolDefinition[]) => void
}

const MILLING_LABELS: Record<MillingType, string> = {
  '2d': '2D',
  chamfer: '2D倒角',
  ramp: '斜插',
}

const COMP_LABELS: Record<CompensationDirection, string> = {
  left: '左补正',
  right: '右补正',
  off: '无补正',
}

const COLOR_SWATCHES = [
  '#ef4444',
  '#2563eb',
  '#16a34a',
  '#10b981',
  '#f97316',
  '#a855f7',
  '#ec4899',
  '#06b6d4',
  '#eab308',
]

function createToolId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

type NumericToolField =
  | 'toolNumber'
  | 'diameter'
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
  | 'defaultFinishAllowance'
  | 'defaultLeadRadius'
  | 'defaultLeadLineLength'
  | 'defaultLeadArcSweep'
  | 'defaultLeadOverlap'
  | 'defaultSpindleSpeed'
  | 'defaultFeedRate'
  | 'defaultPlungeRate'

export default function ToolLibraryModal({ open, tools, onClose, onChangeTools }: Props) {
  const [selectedId, setSelectedId] = useState('')

  const sortedTools = useMemo(
    () => [...tools].sort((a, b) => a.toolNumber - b.toolNumber),
    [tools]
  )

  const selectedTool = useMemo(
    () => tools.find((t) => t.id === selectedId) ?? sortedTools[0] ?? null,
    [tools, selectedId, sortedTools]
  )

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  const updateToolField = <K extends keyof ToolDefinition>(
    toolId: string,
    field: K,
    value: ToolDefinition[K]
  ) => {
    onChangeTools(tools.map((t) => (t.id === toolId ? { ...t, [field]: value } : t)))
  }

  const updateToolNumberField = (toolId: string, field: NumericToolField, raw: string) => {
    const trimmed = raw.trim()
    if (trimmed === '') return
    const num = Number(trimmed)
    if (!Number.isFinite(num)) return
    updateToolField(toolId, field, num)
  }

  const updateToolOptionalDepth = (toolId: string, raw: string) => {
    const trimmed = raw.trim()
    if (trimmed === '') {
      updateToolField(toolId, 'defaultCutDepthOverride', null)
      return
    }
    const num = Number(trimmed)
    if (!Number.isFinite(num)) return
    updateToolField(toolId, 'defaultCutDepthOverride', num)
  }

  const addNewTool = () => {
    const maxT = tools.reduce((m, t) => Math.max(m, t.toolNumber), 0)
    const nextT = Math.min(99, maxT + 1)
    const newTool: ToolDefinition = {
      id: createToolId('tool-custom'),
      toolNumber: nextT,
      name: 'Ø2.0 自定义刀具',
      type: 'endmill',
      diameter: 2.0,
      defaultKind: 'outer-rough',
      millingType: '2d',
      compensationDirection: 'left',
      spindleDirection: 'cw',
      defaultSpindleSpeed: 50000,
      defaultFeedRate: 3000,
      defaultPlungeRate: 1000,
      defaultStepDown: 5.0,
      defaultCutDepthOverride: null,
      defaultFinishAllowance: 0,
      defaultXyPasses: 1,
      defaultXyStepOver: 0.1,
      defaultLeadRadius: 0,
      defaultLeadLineLength: 0,
      defaultLeadArcSweep: 90,
      defaultLeadOverlap: 0,
      depthCutsEnabled: false,
      depthMaxRoughStep: 2.0,
      depthFinishCount: 0,
      depthFinishStep: 1.0,
      depthCutOrder: 'by-contour',
      depthKeepToolDown: false,
      depthCutDirection: 'step-down',
      multiPassesEnabled: false,
      multiRoughCount: 1,
      multiRoughSpacing: 5.0,
      multiFinishCount: 0,
      multiFinishSpacing: 0.5,
      multiSpringPasses: 0,
      multiApplyAllFinish: true,
      multiFinishDepthMode: 'all-depths',
      multiPassOrder: 'by-contour',
      multiRoughDirection: 'one-way',
      multiKeepToolDown: false,
      defaultCoolantM7: false,
      defaultCoolantM8: true,
      defaultCoolantM9: true,
      defaultPauseBefore: false,
      defaultSelector: { source: 'auto', layerFilter: '', minSize: 0, maxSize: 0 },
      color: COLOR_SWATCHES[(nextT - 1) % COLOR_SWATCHES.length],
    }
    onChangeTools([...tools, newTool])
    setSelectedId(newTool.id)
  }

  const cloneTool = (tool: ToolDefinition) => {
    const copy: ToolDefinition = JSON.parse(JSON.stringify(tool))
    copy.id = createToolId('tool-copy')
    copy.name = `${tool.name} (副本)`
    onChangeTools([...tools, copy])
    setSelectedId(copy.id)
  }

  const deleteTool = (toolId: string) => {
    if (tools.length <= 1) return
    const next = tools.filter((t) => t.id !== toolId)
    onChangeTools(next)
    if (selectedId === toolId) {
      setSelectedId(next[0]?.id ?? '')
    }
  }

  const resetDefaultLibrary = () => {
    const defaults = createDefaultToolLibrary()
    onChangeTools(defaults)
    setSelectedId(defaults[0]?.id ?? '')
  }

  if (!open) return null

  return createPortal(
    <div
      className="acam-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="刀库管理"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="acam-tool-modal">
        <header className="acam-tool-modal-head">
          <div className="acam-tool-head-left">
            <div className="acam-head-icon-box">
              <Wrench size={20} />
            </div>
            <div>
              <h2>刀库管理（一把刀绑定一套固定参数）</h2>
              <p>每把刀的切削速度、2D/倒角/斜插、分层切削和 M8/M9/M00 均在此配好，加刀序一键带出</p>
            </div>
          </div>
          <div className="acam-tool-head-actions">
            <button type="button" className="acam-m-btn primary" onClick={addNewTool}>
              <Plus size={16} />
              <span>新增刀具</span>
            </button>
            <button
              type="button"
              className="acam-m-btn"
              title="恢复默认内置刀具库"
              onClick={resetDefaultLibrary}
            >
              <RotateCcw size={15} />
              <span>恢复默认</span>
            </button>
            <button type="button" className="acam-modal-close" title="关闭" onClick={onClose}>
              <X size={20} />
            </button>
          </div>
        </header>

        <div className="acam-tool-modal-body">
          {/* Left Tool List */}
          <div className="acam-tool-list-pane">
            <div className="acam-tool-table-head">
              <span className="acam-col-slot">刀位</span>
              <span className="acam-col-name">刀具名称</span>
              <span className="acam-col-dia">直径</span>
            </div>
            <div className="acam-tool-list-scroll">
              {sortedTools.map((tool) => (
                <div
                  key={tool.id}
                  className={`acam-tool-row${selectedTool?.id === tool.id ? ' active' : ''}`}
                  onClick={() => setSelectedId(tool.id)}
                >
                  <div className="acam-row-top">
                    <span className="acam-t-badge acam-mono" style={{ background: tool.color }}>
                      刀位 {tool.toolNumber}
                    </span>
                    <span className="acam-t-name">{tool.name}</span>
                    <span className="acam-t-dia acam-mono">Ø{tool.diameter}</span>
                  </div>
                  <div className="acam-row-bottom">
                    <div className="acam-row-tags acam-mono">
                      <span className="acam-mini-pill">
                        {MILLING_LABELS[tool.millingType ?? '2d']}
                      </span>
                      <span className="acam-mini-pill">
                        {COMP_LABELS[tool.compensationDirection ?? 'left']}
                      </span>
                      {tool.depthCutsEnabled && (
                        <span className="acam-mini-pill accent">轴向分层</span>
                      )}
                      {tool.multiPassesEnabled && (
                        <span className="acam-mini-pill accent">径向分层</span>
                      )}
                      {tool.defaultPauseBefore && <span className="acam-mini-pill warn">M00</span>}
                    </div>
                    <div className="acam-row-actions" onClick={(event) => event.stopPropagation()}>
                      <button type="button" title="复制刀具" onClick={() => cloneTool(tool)}>
                        <Copy size={14} />
                      </button>
                      <button
                        type="button"
                        title="删除刀具"
                        disabled={tools.length <= 1}
                        onClick={() => deleteTool(tool.id)}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Right Card-Based Editor Workspace */}
          {selectedTool && (
            <div className="acam-tool-editor-pane">
              <div className="acam-editor-banner">
                <span
                  className="acam-t-badge lg acam-mono"
                  style={{ background: selectedTool.color }}
                >
                  刀位 {selectedTool.toolNumber} (T{selectedTool.toolNumber})
                </span>
                <h3>{selectedTool.name}</h3>
                <span className="acam-banner-meta acam-mono">
                  Ø{selectedTool.diameter} · {selectedTool.spindleDirection === 'ccw' ? 'M4' : 'M3'}{' '}
                  S{selectedTool.defaultSpindleSpeed} · F{selectedTool.defaultFeedRate}
                </span>
              </div>

              {/* Card 1: Tool Spec & Cutting Parameters */}
              <section className="acam-cfg-card">
                <div className="acam-cfg-card-title">1. 刀具规格与切削参数</div>
                <div className="acam-field-grid acam-cols-4">
                  <label className="acam-field">
                    <span>
                      机台刀位 <em className="acam-sub-tag">对应T号</em>
                    </span>
                    <input
                      type="number"
                      step="any"
                      value={selectedTool.toolNumber}
                      onChange={(e) =>
                        updateToolNumberField(selectedTool.id, 'toolNumber', e.target.value)
                      }
                    />
                  </label>

                  <label className="acam-field span-2">
                    <span>
                      刀具名称 <em className="acam-sub-tag">写入NC注释</em>
                    </span>
                    <input
                      type="text"
                      value={selectedTool.name}
                      onChange={(e) => updateToolField(selectedTool.id, 'name', e.target.value)}
                    />
                  </label>

                  <label className="acam-field">
                    <span>刀具直径 Ø (mm)</span>
                    <input
                      type="number"
                      step="any"
                      value={selectedTool.diameter}
                      onChange={(e) =>
                        updateToolNumberField(selectedTool.id, 'diameter', e.target.value)
                      }
                    />
                  </label>

                  <label className="acam-field">
                    <span>主轴方向</span>
                    <select
                      value={selectedTool.spindleDirection ?? 'cw'}
                      onChange={(e) =>
                        updateToolField(
                          selectedTool.id,
                          'spindleDirection',
                          e.target.value as SpindleDirection
                        )
                      }
                    >
                      <option value="cw">正转 M3 (顺时针)</option>
                      <option value="ccw">反转 M4 (逆时针)</option>
                    </select>
                  </label>

                  <label className="acam-field">
                    <span>主轴转速 (RPM)</span>
                    <input
                      type="number"
                      step="any"
                      value={selectedTool.defaultSpindleSpeed}
                      onChange={(e) =>
                        updateToolNumberField(
                          selectedTool.id,
                          'defaultSpindleSpeed',
                          e.target.value
                        )
                      }
                    />
                  </label>

                  <label className="acam-field">
                    <span>进给速率 (mm/min)</span>
                    <input
                      type="number"
                      step="any"
                      value={selectedTool.defaultFeedRate}
                      onChange={(e) =>
                        updateToolNumberField(selectedTool.id, 'defaultFeedRate', e.target.value)
                      }
                    />
                  </label>

                  <label className="acam-field">
                    <span>下刀速度 (mm/min)</span>
                    <input
                      type="number"
                      step="any"
                      value={selectedTool.defaultPlungeRate}
                      onChange={(e) =>
                        updateToolNumberField(selectedTool.id, 'defaultPlungeRate', e.target.value)
                      }
                    />
                  </label>
                </div>

                <div className="acam-color-strip">
                  <span className="acam-color-label">
                    画布刀路颜色 <em className="acam-sub-tag">仅界面显示，不写NC</em>
                  </span>
                  <div className="acam-color-row">
                    {COLOR_SWATCHES.map((c) => (
                      <button
                        key={c}
                        type="button"
                        className={`acam-swatch-btn${selectedTool.color === c ? ' active' : ''}`}
                        style={{ background: c }}
                        aria-label={`颜色 ${c}`}
                        onClick={() => updateToolField(selectedTool.id, 'color', c)}
                      />
                    ))}
                  </div>
                </div>
              </section>

              {/* Card 2: Contour Milling, Compensation & Lead-In/Out */}
              <section className="acam-cfg-card">
                <div className="acam-cfg-card-title">2. 外形铣削、补正与进退刀</div>
                <div className="acam-field-grid acam-cols-4">
                  <label className="acam-field">
                    <span>外形铣削方式</span>
                    <select
                      value={selectedTool.millingType ?? '2d'}
                      onChange={(e) =>
                        updateToolField(
                          selectedTool.id,
                          'millingType',
                          e.target.value as MillingType
                        )
                      }
                    >
                      <option value="2d">2D</option>
                      <option value="chamfer">2D 倒角</option>
                      <option value="ramp">斜插</option>
                    </select>
                  </label>

                  <label className="acam-field">
                    <span>补正方向</span>
                    <select
                      value={selectedTool.compensationDirection ?? 'left'}
                      onChange={(e) =>
                        updateToolField(
                          selectedTool.id,
                          'compensationDirection',
                          e.target.value as CompensationDirection
                        )
                      }
                    >
                      <option value="left">左补正</option>
                      <option value="right">右补正</option>
                      <option value="off">关闭 (刀心压线)</option>
                    </select>
                  </label>

                  <label className="acam-field">
                    <span>抛光余量 (mm)</span>
                    <input
                      type="number"
                      step="any"
                      value={selectedTool.defaultFinishAllowance ?? 0}
                      onChange={(e) =>
                        updateToolNumberField(
                          selectedTool.id,
                          'defaultFinishAllowance',
                          e.target.value
                        )
                      }
                    />
                  </label>

                  <label className="acam-field">
                    <span>
                      指定切深 <em className="acam-sub-tag">空=切穿</em>
                    </span>
                    <input
                      type="number"
                      step="any"
                      placeholder="切穿"
                      value={selectedTool.defaultCutDepthOverride ?? ''}
                      onChange={(e) => updateToolOptionalDepth(selectedTool.id, e.target.value)}
                    />
                  </label>

                  <label className="acam-field span-2">
                    <span>
                      进退刀 直线长 / 圆弧R / 扫描角度(°) <em className="acam-sub-tag">0=关闭</em>
                    </span>
                    <div className="acam-tri-input">
                      <input
                        type="number"
                        step="any"
                        placeholder="直线长"
                        title="进退刀切入/切出直线长度 (mm)"
                        value={
                          selectedTool.defaultLeadLineLength ??
                          selectedTool.defaultLeadRadius ??
                          0
                        }
                        onChange={(e) =>
                          updateToolNumberField(
                            selectedTool.id,
                            'defaultLeadLineLength',
                            e.target.value
                          )
                        }
                      />
                      <input
                        type="number"
                        step="any"
                        placeholder="圆弧R"
                        title="进退刀圆弧半径 R (mm)"
                        value={selectedTool.defaultLeadRadius ?? 0}
                        onChange={(e) =>
                          updateToolNumberField(
                            selectedTool.id,
                            'defaultLeadRadius',
                            e.target.value
                          )
                        }
                      />
                      <input
                        type="number"
                        step="any"
                        placeholder="角度90°"
                        title="进退刀圆弧扫描角度 (°)"
                        value={selectedTool.defaultLeadArcSweep ?? 90}
                        onChange={(e) =>
                          updateToolNumberField(
                            selectedTool.id,
                            'defaultLeadArcSweep',
                            e.target.value
                          )
                        }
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
                      value={selectedTool.defaultLeadOverlap ?? 0}
                      onChange={(e) =>
                        updateToolNumberField(
                          selectedTool.id,
                          'defaultLeadOverlap',
                          e.target.value
                        )
                      }
                    />
                  </label>

                  {selectedTool.millingType === 'chamfer' && (
                    <>
                      <label className="acam-field">
                        <span>倒角宽度 (mm)</span>
                        <input
                          type="number"
                          step="any"
                          value={selectedTool.chamferWidth ?? 0.5}
                          onChange={(e) =>
                            updateToolNumberField(selectedTool.id, 'chamferWidth', e.target.value)
                          }
                        />
                      </label>
                      <label className="acam-field">
                        <span>底部偏移 (mm)</span>
                        <input
                          type="number"
                          step="any"
                          value={selectedTool.chamferBottomOffset ?? 0.5}
                          onChange={(e) =>
                            updateToolNumberField(
                              selectedTool.id,
                              'chamferBottomOffset',
                              e.target.value
                            )
                          }
                        />
                      </label>
                    </>
                  )}

                  {selectedTool.millingType === 'ramp' && (
                    <>
                      <label className="acam-field">
                        <span>斜插方式</span>
                        <select
                          value={selectedTool.rampMethod ?? 'angle'}
                          onChange={(e) =>
                            updateToolField(
                              selectedTool.id,
                              'rampMethod',
                              e.target.value as RampMethod
                            )
                          }
                        >
                          <option value="angle">角度</option>
                          <option value="depth">深度</option>
                          <option value="plunge">垂直进刀</option>
                        </select>
                      </label>
                      {(selectedTool.rampMethod ?? 'angle') === 'angle' ? (
                        <label className="acam-field">
                          <span>斜插角度 (°)</span>
                          <input
                            type="number"
                            step="any"
                            value={selectedTool.rampAngle ?? 3}
                            onChange={(e) =>
                              updateToolNumberField(selectedTool.id, 'rampAngle', e.target.value)
                            }
                          />
                        </label>
                      ) : (
                        <label className="acam-field">
                          <span>斜插深度 (mm)</span>
                          <input
                            type="number"
                            step="any"
                            value={selectedTool.rampDepth ?? 1}
                            onChange={(e) =>
                              updateToolNumberField(selectedTool.id, 'rampDepth', e.target.value)
                            }
                          />
                        </label>
                      )}
                    </>
                  )}
                </div>
              </section>

              {/* Card 3: Depth Cuts & Multi Passes */}
              <section className="acam-cfg-card">
                <div className="acam-cfg-card-title">3. 分层切削（勾选后展开配置）</div>

                {/* 轴向分层切削 */}
                <div className={`acam-sub-box${selectedTool.depthCutsEnabled ? ' enabled' : ''}`}>
                  <div className="acam-dc-head-row">
                    <label className="acam-flag-chk">
                      <input
                        type="checkbox"
                        checked={selectedTool.depthCutsEnabled ?? false}
                        onChange={(e) =>
                          updateToolField(selectedTool.id, 'depthCutsEnabled', e.target.checked)
                        }
                      />
                      <span>
                        轴向分层切削 <em className="acam-sub-tag">Z轴上下分层，不勾=一刀到底</em>
                      </span>
                    </label>

                    {selectedTool.depthCutsEnabled && (
                      <label className="acam-flag-chk">
                        <input
                          type="checkbox"
                          checked={selectedTool.depthKeepToolDown ?? false}
                          onChange={(e) =>
                            updateToolField(
                              selectedTool.id,
                              'depthKeepToolDown',
                              e.target.checked
                            )
                          }
                        />
                        <span>不提刀</span>
                      </label>
                    )}
                  </div>

                  {selectedTool.depthCutsEnabled && (
                    <div className="acam-field-grid acam-cols-3 acam-depth-cuts-inner">
                      <label className="acam-field">
                        <span>最大粗切步进量 (mm)</span>
                        <input
                          type="number"
                          step="any"
                          value={selectedTool.depthMaxRoughStep ?? 2.0}
                          onChange={(e) =>
                            updateToolNumberField(
                              selectedTool.id,
                              'depthMaxRoughStep',
                              e.target.value
                            )
                          }
                        />
                      </label>

                      <label className="acam-field">
                        <span>精加工 · 切削次数</span>
                        <input
                          type="number"
                          step="any"
                          value={selectedTool.depthFinishCount ?? 0}
                          onChange={(e) =>
                            updateToolNumberField(
                              selectedTool.id,
                              'depthFinishCount',
                              e.target.value
                            )
                          }
                        />
                      </label>

                      <label className="acam-field">
                        <span>精加工 · 步进 (mm)</span>
                        <input
                          type="number"
                          step="any"
                          value={selectedTool.depthFinishStep ?? 1.0}
                          onChange={(e) =>
                            updateToolNumberField(
                              selectedTool.id,
                              'depthFinishStep',
                              e.target.value
                            )
                          }
                        />
                      </label>

                      <div className="acam-field">
                        <span>轴向分层切削排序</span>
                        <div className="acam-seg-toggle">
                          <button
                            type="button"
                            className={
                              (selectedTool.depthCutOrder ?? 'by-contour') === 'by-contour'
                                ? 'active'
                                : ''
                            }
                            onClick={() =>
                              updateToolField(
                                selectedTool.id,
                                'depthCutOrder',
                                'by-contour' as DepthCutOrder
                              )
                            }
                          >
                            依照外形
                          </button>
                          <button
                            type="button"
                            className={selectedTool.depthCutOrder === 'by-depth' ? 'active' : ''}
                            onClick={() =>
                              updateToolField(
                                selectedTool.id,
                                'depthCutOrder',
                                'by-depth' as DepthCutOrder
                              )
                            }
                          >
                            依照深度
                          </button>
                        </div>
                      </div>

                      <div className="acam-field">
                        <span>轴向分层切削方向</span>
                        <div className="acam-seg-toggle">
                          <button
                            type="button"
                            className={
                              (selectedTool.depthCutDirection ?? 'step-down') === 'step-down'
                                ? 'active'
                                : ''
                            }
                            onClick={() =>
                              updateToolField(
                                selectedTool.id,
                                'depthCutDirection',
                                'step-down' as DepthCutDirection
                              )
                            }
                          >
                            下切
                          </button>
                          <button
                            type="button"
                            className={
                              selectedTool.depthCutDirection === 'step-by-value' ? 'active' : ''
                            }
                            onClick={() =>
                              updateToolField(
                                selectedTool.id,
                                'depthCutDirection',
                                'step-by-value' as DepthCutDirection
                              )
                            }
                          >
                            步进量
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                {/* 径向分层切削 */}
                <div
                  className={`acam-sub-box acam-mt-10${selectedTool.multiPassesEnabled ? ' enabled' : ''}`}
                >
                  <div className="acam-dc-head-row">
                    <label className="acam-flag-chk">
                      <input
                        type="checkbox"
                        checked={selectedTool.multiPassesEnabled ?? false}
                        onChange={(e) =>
                          updateToolField(selectedTool.id, 'multiPassesEnabled', e.target.checked)
                        }
                      />
                      <span>
                        径向分层切削{' '}
                        <em className="acam-sub-tag">XY水平侧壁分多圈，不勾=单圈</em>
                      </span>
                    </label>

                    {selectedTool.multiPassesEnabled && (
                      <label className="acam-flag-chk">
                        <input
                          type="checkbox"
                          checked={selectedTool.multiKeepToolDown ?? false}
                          onChange={(e) =>
                            updateToolField(
                              selectedTool.id,
                              'multiKeepToolDown',
                              e.target.checked
                            )
                          }
                        />
                        <span>不提刀</span>
                      </label>
                    )}
                  </div>

                  {selectedTool.multiPassesEnabled && (
                    <div className="acam-field-grid acam-cols-3 acam-depth-cuts-inner">
                      <label className="acam-field">
                        <span>粗切 · 次数 / 间距(mm)</span>
                        <div className="acam-dual-input">
                          <input
                            type="number"
                            step="any"
                            placeholder="次数"
                            value={selectedTool.multiRoughCount ?? 1}
                            onChange={(e) =>
                              updateToolNumberField(
                                selectedTool.id,
                                'multiRoughCount',
                                e.target.value
                              )
                            }
                          />
                          <input
                            type="number"
                            step="any"
                            placeholder="间距"
                            value={selectedTool.multiRoughSpacing ?? 5.0}
                            onChange={(e) =>
                              updateToolNumberField(
                                selectedTool.id,
                                'multiRoughSpacing',
                                e.target.value
                              )
                            }
                          />
                        </div>
                      </label>

                      <label className="acam-field">
                        <span>精加工 · 次数 / 间距(mm)</span>
                        <div className="acam-dual-input">
                          <input
                            type="number"
                            step="any"
                            placeholder="次数"
                            value={selectedTool.multiFinishCount ?? 0}
                            onChange={(e) =>
                              updateToolNumberField(
                                selectedTool.id,
                                'multiFinishCount',
                                e.target.value
                              )
                            }
                          />
                          <input
                            type="number"
                            step="any"
                            placeholder="间距"
                            value={selectedTool.multiFinishSpacing ?? 0.5}
                            onChange={(e) =>
                              updateToolNumberField(
                                selectedTool.id,
                                'multiFinishSpacing',
                                e.target.value
                              )
                            }
                          />
                        </div>
                      </label>

                      <label className="acam-field">
                        <span>弹簧走刀次数</span>
                        <input
                          type="number"
                          step="any"
                          value={selectedTool.multiSpringPasses ?? 0}
                          onChange={(e) =>
                            updateToolNumberField(
                              selectedTool.id,
                              'multiSpringPasses',
                              e.target.value
                            )
                          }
                        />
                      </label>

                      <label className="acam-field">
                        <span>精车路径</span>
                        <select
                          value={selectedTool.multiFinishDepthMode ?? 'all-depths'}
                          onChange={(e) =>
                            updateToolField(
                              selectedTool.id,
                              'multiFinishDepthMode',
                              e.target.value as MultiFinishDepthMode
                            )
                          }
                        >
                          <option value="all-depths">所有深度</option>
                          <option value="final-depth">最终深度</option>
                          <option value="by-rough-depth">依照粗车轴向分层切削定义</option>
                        </select>
                      </label>

                      <div className="acam-field">
                        <span>径向分层切削顺序</span>
                        <div className="acam-seg-toggle">
                          <button
                            type="button"
                            className={
                              (selectedTool.multiPassOrder ?? 'by-contour') === 'by-contour'
                                ? 'active'
                                : ''
                            }
                            onClick={() =>
                              updateToolField(
                                selectedTool.id,
                                'multiPassOrder',
                                'by-contour' as MultiPassOrder
                              )
                            }
                          >
                            依照外形
                          </button>
                          <button
                            type="button"
                            className={selectedTool.multiPassOrder === 'by-pass' ? 'active' : ''}
                            onClick={() =>
                              updateToolField(
                                selectedTool.id,
                                'multiPassOrder',
                                'by-pass' as MultiPassOrder
                              )
                            }
                          >
                            依据路径
                          </button>
                        </div>
                      </div>

                      <div className="acam-field">
                        <span>粗加工切削方向</span>
                        <div className="acam-seg-toggle">
                          <button
                            type="button"
                            className={
                              (selectedTool.multiRoughDirection ?? 'one-way') === 'one-way'
                                ? 'active'
                                : ''
                            }
                            onClick={() =>
                              updateToolField(
                                selectedTool.id,
                                'multiRoughDirection',
                                'one-way' as MultiRoughDirection
                              )
                            }
                          >
                            单向
                          </button>
                          <button
                            type="button"
                            className={
                              selectedTool.multiRoughDirection === 'zig-zag' ? 'active' : ''
                            }
                            onClick={() =>
                              updateToolField(
                                selectedTool.id,
                                'multiRoughDirection',
                                'zig-zag' as MultiRoughDirection
                              )
                            }
                          >
                            双向
                          </button>
                        </div>
                      </div>

                      <div
                        className={`acam-rough-depth-rule-box${
                          (selectedTool.multiFinishDepthMode ?? 'all-depths') !== 'by-rough-depth'
                            ? ' disabled'
                            : ''
                        }`}
                      >
                        <label className="acam-rule-radio-row">
                          <input
                            type="radio"
                            name={`tl-mp-rule-${selectedTool.id}`}
                            disabled={
                              (selectedTool.multiFinishDepthMode ?? 'all-depths') !==
                              'by-rough-depth'
                            }
                            checked={
                              (selectedTool.multiRoughDepthRule ?? 'every-n-cuts') ===
                              'every-n-cuts'
                            }
                            onChange={() =>
                              updateToolField(
                                selectedTool.id,
                                'multiRoughDepthRule',
                                'every-n-cuts' as MultiRoughDepthRule
                              )
                            }
                          />
                          <span>每层切削次数</span>
                          <input
                            type="number"
                            step="any"
                            className="acam-rule-num-input"
                            disabled={
                              (selectedTool.multiFinishDepthMode ?? 'all-depths') !==
                                'by-rough-depth' ||
                              (selectedTool.multiRoughDepthRule ?? 'every-n-cuts') !==
                                'every-n-cuts'
                            }
                            value={selectedTool.multiRoughDepthInterval ?? 1}
                            onChange={(e) =>
                              updateToolNumberField(
                                selectedTool.id,
                                'multiRoughDepthInterval',
                                e.target.value
                              )
                            }
                          />
                        </label>
                        <label className="acam-rule-radio-row">
                          <input
                            type="radio"
                            name={`tl-mp-rule-${selectedTool.id}`}
                            disabled={
                              (selectedTool.multiFinishDepthMode ?? 'all-depths') !==
                              'by-rough-depth'
                            }
                            checked={selectedTool.multiRoughDepthRule === 'finish-per-depth'}
                            onChange={() =>
                              updateToolField(
                                selectedTool.id,
                                'multiRoughDepthRule',
                                'finish-per-depth' as MultiRoughDepthRule
                              )
                            }
                          />
                          <span>每层精修次数</span>
                          <input
                            type="number"
                            step="any"
                            className="acam-rule-num-input"
                            disabled={
                              (selectedTool.multiFinishDepthMode ?? 'all-depths') !==
                                'by-rough-depth' ||
                              selectedTool.multiRoughDepthRule !== 'finish-per-depth'
                            }
                            value={selectedTool.multiRoughDepthFinishCount ?? 1}
                            onChange={(e) =>
                              updateToolNumberField(
                                selectedTool.id,
                                'multiRoughDepthFinishCount',
                                e.target.value
                              )
                            }
                          />
                        </label>
                      </div>

                      <label className="acam-flag-chk span-3">
                        <input
                          type="checkbox"
                          checked={selectedTool.multiApplyAllFinish ?? true}
                          onChange={(e) =>
                            updateToolField(
                              selectedTool.id,
                              'multiApplyAllFinish',
                              e.target.checked
                            )
                          }
                        />
                        <span>应用于所有精车路径</span>
                      </label>
                    </div>
                  )}
                </div>
              </section>

              {/* Card 4: Machine M-Code Switches */}
              <section className="acam-cfg-card">
                <div className="acam-cfg-card-title">4. 机床冷却与暂停指令（直接写入 NC）</div>
                <div className="acam-mcode-grid">
                  <label
                    className={`acam-mcode-tile${selectedTool.defaultCoolantM7 ? ' on' : ''}`}
                  >
                    <input
                      type="checkbox"
                      checked={selectedTool.defaultCoolantM7 ?? false}
                      onChange={(e) =>
                        updateToolField(selectedTool.id, 'defaultCoolantM7', e.target.checked)
                      }
                    />
                    <div>
                      <strong>喷雾/吹气开 (M7)</strong>
                      <span>Mist 气雾/吹气开</span>
                    </div>
                  </label>

                  <label
                    className={`acam-mcode-tile${
                      selectedTool.defaultCoolantM8 ?? true ? ' on' : ''
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={selectedTool.defaultCoolantM8 ?? true}
                      onChange={(e) =>
                        updateToolField(selectedTool.id, 'defaultCoolantM8', e.target.checked)
                      }
                    />
                    <div>
                      <strong>喷水/冷却开 (M8)</strong>
                      <span>Flood 冷却液开</span>
                    </div>
                  </label>

                  <label
                    className={`acam-mcode-tile${
                      selectedTool.defaultCoolantM9 ?? true ? ' on' : ''
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={selectedTool.defaultCoolantM9 ?? true}
                      onChange={(e) =>
                        updateToolField(selectedTool.id, 'defaultCoolantM9', e.target.checked)
                      }
                    />
                    <div>
                      <strong>冷却关闭 (M9)</strong>
                      <span>切完抬刀统一关</span>
                    </div>
                  </label>

                  <label
                    className={`acam-mcode-tile warn-tile${
                      selectedTool.defaultPauseBefore ? ' on' : ''
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={selectedTool.defaultPauseBefore ?? false}
                      onChange={(e) =>
                        updateToolField(selectedTool.id, 'defaultPauseBefore', e.target.checked)
                      }
                    />
                    <div>
                      <strong>换刀暂停 (M00)</strong>
                      <span>换刀停机待确认</span>
                    </div>
                  </label>
                </div>
              </section>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  )
}

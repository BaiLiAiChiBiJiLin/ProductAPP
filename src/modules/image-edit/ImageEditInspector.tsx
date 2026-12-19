import { Button, InputNumber, Segmented, Slider, Switch, Tag } from 'antd'
import {
  ArrowDownToLine, ArrowUpToLine, Circle, Crosshair,
  Hand, PanelBottom, Plus, Redo2, RotateCcw, Sparkles, Trash2, Undo2, Waypoints,
} from 'lucide-react'
import { positionPresets, roundPreset, standeePreset, type HolePositionPreset } from './attachmentGeometry'
import type { ContourEditTool } from './contourEditing'
import type { Background, EditTab, ImageEditOptions, ImportedArtwork, RoundHoleItem } from './types'

const offsetPresets = [1.5, 2, 3]

const contourToolHints: Record<ContourEditTool, string> = {
  view: '滚轮缩放，拖动平移。可用「调节点 / 平滑」直接在画布修边。',
  vertex: '框选多个节点按 Delete 删除，删除后自动圆滑过渡；也可拖动节点或双击删点。',
  smooth: '沿边缘拖动以平滑曲线，保留主要节点。按 [ / ] 可调整范围。',
}

function NumberField({ label, value, onChange, min, max, step = 0.1, disabled }: {
  label: string; value: number | null; onChange: (value: number | null) => void;
  min?: number; max?: number; step?: number; disabled?: boolean;
}) {
  return <label>{label}<InputNumber aria-label={label} value={value} min={min} max={max} step={step} disabled={disabled} onChange={onChange} /></label>
}

function ColorField({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return <label className="order-image-color">{label}<input aria-label={label} type="color" value={value} onChange={event => onChange(event.target.value)} /></label>
}

type Props = {
  tab: EditTab; options: ImageEditOptions; background: Background; mask?: ImportedArtwork;
  onPlaceHole: (hole: RoundHoleItem, preset: HolePositionPreset) => void;
  canUndoAttachment: boolean; onUndoAttachment: () => void;
  roundHoles: RoundHoleItem[]; selectedHoleId?: string;
  onSelectHole: (id: string) => void; onAddHole: () => void; onRemoveHole: (id: string) => void;
  onUpdateHole: (id: string, change: Partial<RoundHoleItem>) => void;
  onRoundPreset: () => void;
  onOptions: (change: Partial<ImageEditOptions>) => void; onBackground: (change: Partial<Background>) => void;
  onImportLayer: (kind: 'background' | 'mask') => void; onRemoveMask: () => void; busy: boolean;
  contourTool: ContourEditTool; onContourToolChange: (tool: ContourEditTool) => void;
  brushRadiusMm: number; onBrushRadiusChange: (radius: number) => void;
  canEditContour: boolean; hasCustomOutline: boolean; contourNodes: number;
  canUndoContour: boolean; canRedoContour: boolean;
  onGlobalSmoothContour: () => void;
  onUndoContour: () => void; onRedoContour: () => void; onResetContour: () => void;
}

export default function ImageEditInspector({
  tab, options, background, mask, onPlaceHole, canUndoAttachment, onUndoAttachment,
  roundHoles, selectedHoleId, onSelectHole, onAddHole, onRemoveHole, onUpdateHole,
  onRoundPreset, onOptions, onBackground, onImportLayer, onRemoveMask, busy,
  contourTool, onContourToolChange, brushRadiusMm, onBrushRadiusChange, canEditContour, hasCustomOutline, contourNodes,
  canUndoContour, canRedoContour, onGlobalSmoothContour,
  onUndoContour, onRedoContour, onResetContour,
}: Props) {
  function field<K extends keyof ImageEditOptions>(key: K, label: string, config: { min?: number; max?: number; step?: number; optional?: boolean } = {}) {
    return <NumberField label={label} value={options[key] as number | null} {...config}
      onChange={value => { if (value !== null || config.optional) onOptions({ [key]: value }) }} />
  }

  if (tab === 'canvas') return <>
    <section className="order-image-contour-editor" aria-label="一键巡边">
      <div className="order-image-section-head">
        <h2>巡边</h2>
        {hasCustomOutline && <Tag color="blue" className="order-image-custom-tag">已手动微调</Tag>}
      </div>
      <div className="order-image-offset-presets" role="group" aria-label="巡边外扩预设">
        {offsetPresets.map(mm => (
          <Button
            key={mm}
            size="small"
            type={options.outlineOffsetMm === mm && !hasCustomOutline ? 'primary' : 'default'}
            disabled={busy}
            onClick={() => onOptions({ outlineOffsetMm: mm })}
          >
            外扩 {mm}mm
          </Button>
        ))}
      </div>
      <div className="order-image-fields">
        {field('outlineOffsetMm', '巡边外扩（mm）')}
        <div />
      </div>
      <div className="order-image-fields">
        {field('widthMm', '图稿宽度（mm）', { min: 0 })}
        {field('heightMm', '图稿高度（mm）', { min: 0 })}
      </div>
    </section>

    <section className="order-image-contour-editor" aria-label="巡边线条编辑">
      <div className="order-image-section-head">
        <h2>画布修边</h2>
        {canEditContour && contourNodes > 0 && <span className="order-image-hint">{contourNodes} 个节点</span>}
      </div>
      <Segmented<ContourEditTool>
        block
        size="small"
        disabled={!canEditContour || busy}
        value={contourTool}
        onChange={onContourToolChange}
        options={[
          { value: 'view', label: <span className="order-image-tool-opt"><Hand size={13} />浏览</span> },
          { value: 'vertex', label: <span className="order-image-tool-opt"><Waypoints size={13} />调节点</span> },
          { value: 'smooth', label: <span className="order-image-tool-opt"><Sparkles size={13} />平滑</span> },
        ]}
      />
      <p className="order-image-hint">{contourToolHints[contourTool]}</p>
      {contourTool === 'smooth' && (
        <label>平滑范围 · {brushRadiusMm.toFixed(1)} mm
          <Slider
            ariaLabelForHandle="平滑范围"
            min={0.5}
            max={15}
            step={0.5}
            disabled={!canEditContour || busy}
            value={brushRadiusMm}
            onChange={onBrushRadiusChange}
          />
        </label>
      )}
      <Button type="primary" ghost icon={<Sparkles size={14} />} disabled={!canEditContour || busy} onClick={onGlobalSmoothContour}>
        一键平滑
      </Button>
      <div className="order-image-contour-actions">
        <Button size="small" icon={<Undo2 size={14} />} disabled={!canUndoContour || busy} onClick={onUndoContour}>撤销</Button>
        <Button size="small" icon={<Redo2 size={14} />} disabled={!canRedoContour || busy} onClick={onRedoContour}>重做</Button>
      </div>
      {hasCustomOutline && (
        <Button size="small" icon={<RotateCcw size={14} />} disabled={busy} onClick={onResetContour}>恢复自动巡边</Button>
      )}
    </section>
  </>

  if (tab === 'holes') {
    const activeHole = options.mode === 'roundHole'
      ? roundHoles.find(item => item.id === selectedHoleId) ?? roundHoles[0]
      : undefined
    const activeDiameter = activeHole ? activeHole.diameterMm : options.holeDiameterMm
    const activeOuter = activeHole ? activeHole.outerDiameterMm : options.holeOuterDiameterMm

    return <>
      <div className="order-image-section-head">
        <h2>孔与插口</h2>
        <Button size="small" icon={<Undo2 size={14} />} disabled={!canUndoAttachment || busy} onClick={onUndoAttachment}>撤销孔位</Button>
      </div>
      {options.mode === 'roundHole' && (
        <section className="order-image-hole-list-section" aria-label="孔位列表">
          <div className="order-image-section-head">
            <h3>孔位列表（{roundHoles.length}）</h3>
            <Button size="small" type="dashed" icon={<Plus size={14} />} disabled={busy} onClick={onAddHole}>添加孔位</Button>
          </div>
          <div className="order-image-hole-list">
            {roundHoles.map((item, index) => {
              const isSelected = activeHole?.id === item.id
              return (
                <div key={item.id} className={`order-image-hole-chip${isSelected ? ' is-selected' : ''}`}>
                  <button
                    type="button"
                    className="order-image-hole-chip-select"
                    aria-pressed={isSelected}
                    onClick={() => onSelectHole(item.id)}
                  >
                    <span>孔 {index + 1}</span>
                    <small>ϕ{Number(item.diameterMm.toFixed(1))}</small>
                  </button>
                  {roundHoles.length > 1 && (
                    <button
                      type="button"
                      className="order-image-hole-chip-remove"
                      aria-label={`删除孔 ${index + 1}`}
                      disabled={busy}
                      onClick={() => onRemoveHole(item.id)}
                    >
                      <Trash2 size={12} />
                    </button>
                  )}
                </div>
              )
            })}
          </div>
          <p className="order-image-hint">可添加多个圆孔。拖动松手或修改参数后自动更新轮廓。</p>
        </section>
      )}
      {options.mode === 'roundHole' && activeDiameter > 0 && activeHole && <section className="order-image-hole-presets" aria-label="重置孔位">
        <h3>快捷孔位</h3>
        <div className="order-image-hole-positions">
          {positionPresets.map(({ label, value }, index) => {
            const Icon = [ArrowUpToLine, Crosshair, ArrowDownToLine][index]
            return <Button key={label} icon={<Icon size={16} />} aria-label={`重置孔位：${label}`}
              onClick={() => onPlaceHole(activeHole, value)}>{label}</Button>
          })}
        </div>
      </section>}
      <h3>圆孔</h3>
      <Button className="order-image-attachment-preset" icon={<Circle size={16} />}
        aria-pressed={options.mode === 'roundHole' && activeDiameter === roundPreset.holeDiameterMm && activeOuter === roundPreset.holeOuterDiameterMm}
        disabled={busy} onClick={onRoundPreset}>
        标准圆孔 <small>ϕ 3 / 7 mm</small>
      </Button>
      <div className="order-image-fields">
        <NumberField label="内径（mm）" value={activeDiameter} min={0} onChange={value => {
          if (value === null) return
          if (options.mode === 'roundHole' && activeHole) {
            const nextClearance = activeOuter !== null ? Math.max(0, (activeOuter - value) / 2) : activeHole.edgeClearanceMm
            onUpdateHole(activeHole.id, { diameterMm: value, edgeClearanceMm: nextClearance })
          } else {
            const nextClearance = options.holeOuterDiameterMm !== null ? Math.max(0, (options.holeOuterDiameterMm - value) / 2) : options.holeEdgeClearanceMm
            onOptions({ holeDiameterMm: value, holeEdgeClearanceMm: nextClearance })
          }
        }} />
        <NumberField label="外径（mm）" value={activeOuter} min={0} onChange={value => {
          if (options.mode === 'roundHole' && activeHole) {
            const nextClearance = value !== null ? Math.max(0, (value - activeDiameter) / 2) : activeHole.edgeClearanceMm
            onUpdateHole(activeHole.id, { outerDiameterMm: value, edgeClearanceMm: nextClearance })
          } else {
            const nextClearance = value !== null ? Math.max(0, (value - options.holeDiameterMm) / 2) : options.holeEdgeClearanceMm
            onOptions({ holeOuterDiameterMm: value, holeEdgeClearanceMm: nextClearance })
          }
        }} />
      </div>
      <h3>插口</h3>
      <Button className="order-image-attachment-preset" icon={<PanelBottom size={16} />}
        aria-pressed={options.mode === 'standee' && options.standeeWidthMm === standeePreset.standeeWidthMm &&
          options.standeeHeightMm === standeePreset.standeeHeightMm && options.standeeStepHeightMm === standeePreset.standeeStepHeightMm}
        onClick={() => onOptions({ ...standeePreset, mode: 'standee', holes: [], position: options.mode === 'standee' ? options.position : null })}>
        标准插口 <small>15.6 × 4 mm</small>
      </Button>
      <div className="order-image-fields">{field('standeeWidthMm', '插口宽度（mm）', { min: 0 })}{field('standeeHeightMm', '插口总高（mm）', { min: 0 })}</div>
      <div className="order-image-fields">
        {field('standeeStepHeightMm', '台阶高度（mm）', { min: 0 })}
        {field('holeEdgeClearanceMm', '插口边距（mm）', { min: 0 })}
      </div>
    </>
  }

  if (tab === 'background') return <>
    <h2>背景 / 彩窗</h2>
    <Segmented<Background['mode']> block value={background.mode} options={[
      { label: '无', value: 'none' }, { label: '纯色', value: 'solid' }, { label: '渐变', value: 'gradient' }, { label: '图片', value: 'image' },
    ]} onChange={mode => onBackground({ mode })} />
    {(background.mode === 'solid' || background.mode === 'gradient') && <>
      <div className="order-image-swatches">
        {['#FFFFFF', '#E3F2FD', '#F8DDEA', '#E4F1EB', '#152842'].map(color => <button key={color}
          aria-label={`背景色 ${color}`} aria-pressed={background.color === color} style={{ background: color }}
          onClick={() => onBackground({ color })} />)}
      </div>
      <ColorField label={background.mode === 'gradient' ? '渐变起色' : '自定义颜色'} value={background.color} onChange={color => onBackground({ color })} />
      {background.mode === 'gradient' && <>
        <ColorField label="渐变止色" value={background.endColor} onChange={endColor => onBackground({ endColor })} />
        <NumberField label="渐变角度（°）" value={background.angle} step={1} onChange={angle => { if (angle !== null) onBackground({ angle }) }} />
      </>}
    </>}
    {background.mode === 'image' && <>
      <Button disabled={busy} onClick={() => onImportLayer('background')}>{background.image ? '替换背景图片' : '导入背景图片'}</Button>
      {background.image && <span className="order-image-layer-name">{background.image.fileName}</span>}
      <div className="order-image-fields">
        <NumberField label="背景 X（mm）" value={background.x} onChange={x => { if (x !== null) onBackground({ x }) }} />
        <NumberField label="背景 Y（mm）" value={background.y} onChange={y => { if (y !== null) onBackground({ y }) }} />
        <NumberField label="背景缩放（%）" value={Math.round(background.scale * 100)} min={1} step={1} onChange={scale => { if (scale) onBackground({ scale: scale / 100 }) }} />
        <NumberField label="背景旋转（°）" value={background.rotation} step={1} onChange={rotation => { if (rotation !== null) onBackground({ rotation }) }} />
      </div>
    </>}
    {background.mode !== 'none' && <label>背景不透明度 · {Math.round(background.opacity * 100)}%
      <Slider ariaLabelForHandle="背景不透明度" value={Math.round(background.opacity * 100)} onChange={opacity => onBackground({ opacity: opacity / 100 })} />
    </label>}
  </>

  return <>
    <h2>白墨</h2>
    <div className="order-image-toggle"><span>生成白墨</span><Switch aria-label="生成白墨" checked={options.whiteInk} onChange={whiteInk => onOptions({ whiteInk })} /></div>
    <div className="order-image-toggle"><span>启用内缩</span><Switch aria-label="启用内缩" checked={options.whiteInkContract} disabled={!options.whiteInk} onChange={whiteInkContract => onOptions({ whiteInkContract })} /></div>
    {options.whiteInk && options.whiteInkContract && field('whiteInkContractMm', '白墨内缩（mm）', { min: 0, max: 5 })}
    <label>白墨预览不透明度 · {Math.round(options.whiteInkOpacity * 100)}%
      <Slider ariaLabelForHandle="白墨预览不透明度" disabled={!options.whiteInk} value={Math.round(options.whiteInkOpacity * 100)} onChange={whiteInkOpacity => onOptions({ whiteInkOpacity: whiteInkOpacity / 100 })} />
    </label>
    <Button disabled={busy || !options.whiteInk} onClick={() => onImportLayer('mask')}>{mask ? '替换白墨蒙版' : '导入白墨蒙版'}</Button>
    <p className="order-image-hint">蒙版使用同尺寸的透明 PNG，以纯黑标记白墨区域。</p>
    {mask && <div className="order-image-toggle"><span className="order-image-layer-name">{mask.fileName}</span><Button type="link" danger disabled={busy} onClick={onRemoveMask}>移除</Button></div>}
  </>
}

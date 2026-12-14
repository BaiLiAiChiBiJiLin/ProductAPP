import { Button, Input, InputNumber, Segmented, Slider, Switch, Tag } from 'antd'
import {
  ArrowDownToLine, ArrowUpToLine, Circle, Crosshair,
  Hand, Move, PanelBottom, Plus, Redo2, RotateCcw, Sparkles, Trash2, Undo2, Waypoints,
} from 'lucide-react'
import { useRef, useState } from 'react'
import { positionPreset, positionPresets, roundPreset, standeePreset } from './attachmentGeometry'
import type { ContourEditTool } from './contourEditing'
import type { Background, Box, EditTab, ImageEditOptions, ImportedArtwork, Point, RoundHoleItem } from './types'

const offsetPresets = [1.5, 2, 3]

const contourToolHints: Record<ContourEditTool, string> = {
  view: '滚轮缩放，拖动平移。可用「调节点 / 推拉 / 平滑」直接在画布修边。',
  vertex: '框选多个节点按 Delete 删除，删除后自动圆滑过渡；也可拖动节点或双击删点。',
  push: '按住拖动推拉节点弧度位置；按 [ / ] 可调整范围大小。',
  smooth: '用鼠标扫过锯齿或尖角边缘，扫哪里平滑哪里；按 [ / ] 可调整范围大小。',
}

function NumberField({ label, value, onChange, min, max, step = 0.1, disabled }: {
  label: string; value: number | null; onChange: (value: number | null) => void;
  min?: number; max?: number; step?: number; disabled?: boolean;
}) {
  return <label>{label}<InputNumber aria-label={label} value={value} min={min} max={max} step={step} disabled={disabled} onChange={onChange} /></label>
}

function CoordinateField({ label, value, disabled, onChange }: { label: string; value?: number; disabled?: boolean; onChange: (value: number) => void }) {
  const formatted = value === undefined ? '' : String(Number(value.toFixed(3)))
  const [draft, setDraft] = useState<string>()
  const cancelled = useRef(false)
  return <label>{label}<Input aria-label={label} type="number" step="any" value={draft ?? formatted} disabled={disabled || value === undefined}
    onFocus={() => { cancelled.current = false; setDraft(formatted) }} onChange={event => setDraft(event.target.value)}
    onBlur={() => {
      const next = draft?.trim() ? Number(draft) : NaN
      if (!cancelled.current && Number.isFinite(next) && next !== value) onChange(next)
      setDraft(undefined)
    }}
    onKeyDown={event => {
      if (event.key !== 'Enter' && event.key !== 'Escape') return
      event.preventDefault()
      cancelled.current = event.key === 'Escape'
      event.currentTarget.blur()
    }} /></label>
}

function ColorField({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return <label className="order-image-color">{label}<input aria-label={label} type="color" value={value} onChange={event => onChange(event.target.value)} /></label>
}

type Props = {
  tab: EditTab; options: ImageEditOptions; background: Background; mask?: ImportedArtwork; point?: Point;
  placement?: Box; confirming?: boolean; attachmentError?: string;
  roundHoles: RoundHoleItem[]; selectedHoleId?: string;
  onSelectHole: (id: string) => void; onAddHole: () => void; onRemoveHole: (id: string) => void;
  onUpdateHole: (id: string, change: Partial<RoundHoleItem>) => void;
  onAttachmentComplete: () => void; onRoundPreset: () => void;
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
  tab, options, background, mask, point, placement, confirming, attachmentError,
  roundHoles, selectedHoleId, onSelectHole, onAddHole, onRemoveHole, onUpdateHole,
  onAttachmentComplete, onRoundPreset, onOptions, onBackground, onImportLayer, onRemoveMask, busy,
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
          { value: 'push', label: <span className="order-image-tool-opt"><Move size={13} />推拉</span> },
          { value: 'smooth', label: <span className="order-image-tool-opt"><Sparkles size={13} />平滑</span> },
        ]}
      />
      <p className="order-image-hint">{contourToolHints[contourTool]}</p>
      {(contourTool === 'push' || contourTool === 'smooth') && (
        <label>{contourTool === 'smooth' ? '平滑范围' : '推拉范围'} · {brushRadiusMm.toFixed(1)} mm
          <Slider
            ariaLabelForHandle={contourTool === 'smooth' ? '平滑范围' : '推拉范围'}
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
    const activePoint = options.mode === 'roundHole' && activeHole
      ? { x: activeHole.x, y: activeHole.y }
      : point
    const activeDiameter = activeHole ? activeHole.diameterMm : options.holeDiameterMm
    const activeOuter = activeHole ? activeHole.outerDiameterMm : options.holeOuterDiameterMm
    const activeClearance = activeHole ? activeHole.edgeClearanceMm : options.holeEdgeClearanceMm

    return <>
      <h2>孔与插口</h2>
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
          <p className="order-image-hint">可添加多个圆孔，点击列表或画布圆孔切换并拖动调整。</p>
        </section>
      )}
      {options.mode === 'roundHole' && activeDiameter > 0 && activeHole && <section className="order-image-hole-presets" aria-label="重置孔位">
        <h3>重置孔位</h3>
        <div className="order-image-hole-positions">
          {positionPresets.map(({ label, yRatio }, index) => {
            const Icon = [ArrowUpToLine, Crosshair, ArrowDownToLine][index]
            return <Button key={label} icon={<Icon size={16} />} aria-label={`重置孔位：${label}`}
              onClick={() => {
                const preset = positionPreset(options, yRatio, placement)
                onUpdateHole(activeHole.id, { x: preset.x, y: preset.y })
              }}>{label}</Button>
          })}
        </div>
      </section>}
      {options.mode !== 'outline' && <>
        <div className="order-image-fields">
          <CoordinateField label="位置 X（mm）" value={activePoint?.x} onChange={x => {
            if (!activePoint) return
            if (options.mode === 'roundHole' && activeHole) onUpdateHole(activeHole.id, { x })
            else onOptions({ position: { x, y: activePoint.y } })
          }} />
          <CoordinateField label={options.mode === 'standee' ? '吸附 Y（mm）' : '位置 Y（mm）'}
            value={activePoint?.y} disabled={options.mode === 'standee'}
            onChange={y => {
              if (!activePoint) return
              if (options.mode === 'roundHole' && activeHole) onUpdateHole(activeHole.id, { y })
              else onOptions({ position: { x: activePoint.x, y } })
            }} />
        </div>
        <Button onClick={() => {
          if (options.mode === 'roundHole' && activeHole) {
            const preset = positionPreset(options, 0.13, placement)
            onUpdateHole(activeHole.id, { x: preset.x, y: preset.y })
          } else {
            onOptions({ position: null })
          }
        }}>恢复自动位置</Button>
      </>}
      <h3>圆孔</h3>
      <Button className="order-image-attachment-preset" icon={<Circle size={16} />}
        aria-pressed={options.mode === 'roundHole' && activeDiameter === roundPreset.holeDiameterMm && activeOuter === roundPreset.holeOuterDiameterMm}
        disabled={busy} onClick={onRoundPreset}>
        标准圆孔 <small>ϕ 3.5 / 7 mm</small>
      </Button>
      <div className="order-image-fields">
        <NumberField label="内径（mm）" value={activeDiameter} min={0} onChange={value => {
          if (value === null) return
          if (options.mode === 'roundHole' && activeHole) onUpdateHole(activeHole.id, { diameterMm: value })
          else onOptions({ holeDiameterMm: value })
        }} />
        <NumberField label="外径（mm）" value={activeOuter} min={0} onChange={value => {
          if (value === null) return
          if (options.mode === 'roundHole' && activeHole) onUpdateHole(activeHole.id, { outerDiameterMm: value })
          else onOptions({ holeOuterDiameterMm: value })
        }} />
      </div>
      <NumberField label="孔／插口边距（mm）" value={activeClearance} min={0} onChange={value => {
        if (value === null) return
        if (options.mode === 'roundHole' && activeHole) onUpdateHole(activeHole.id, { edgeClearanceMm: value })
        else onOptions({ holeEdgeClearanceMm: value })
      }} />
      <h3>插口</h3>
      <Button className="order-image-attachment-preset" icon={<PanelBottom size={16} />}
        aria-pressed={options.mode === 'standee' && options.standeeWidthMm === standeePreset.standeeWidthMm &&
          options.standeeHeightMm === standeePreset.standeeHeightMm && options.standeeStepHeightMm === standeePreset.standeeStepHeightMm}
        onClick={() => onOptions({ ...standeePreset, mode: 'standee', position: options.mode === 'standee' ? options.position : null })}>
        标准插口 <small>15.6 × 4 mm</small>
      </Button>
      <div className="order-image-fields">{field('standeeWidthMm', '插口宽度（mm）', { min: 0 })}{field('standeeHeightMm', '插口总高（mm）', { min: 0 })}</div>
      {field('standeeStepHeightMm', '台阶高度（mm）', { min: 0 })}
      <Button type="primary" aria-label="完成" loading={confirming} disabled={busy || Boolean(attachmentError)} onClick={onAttachmentComplete}>完成</Button>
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

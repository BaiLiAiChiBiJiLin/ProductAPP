import { Button, Collapse, Input, InputNumber, Segmented, Select, Slider, Switch } from 'antd'
import { ArrowDownToLine, ArrowUpToLine, ChevronDown, ChevronRight, Crosshair, Circle, PanelBottom } from 'lucide-react'
import { useRef, useState } from 'react'
import { positionPreset, positionPresets, roundPreset, standeePreset } from './attachmentGeometry'
import type { Background, Box, EditTab, ImageEditOptions, ImportedArtwork, Point } from './types'

const outlineShapes = [
  ['customize', '按图稿透明轮廓'], ['circle', '圆形'], ['square', '正方形'], ['heart', '爱心'],
  ['rectangle', '矩形'], ['rhombus', '菱形'], ['clover', '四叶草'], ['cat', '猫形'],
  ['teardrop', '水滴'], ['apple', '苹果'], ['oval', '椭圆'], ['flower', '花朵'],
  ['diamond', '钻石'], ['rounded-triangle', '圆角三角形'], ['arch', '拱形'], ['semicircle', '半圆'],
  ['bear', '熊形'], ['rounded-octagon', '圆角八边形'], ['scalloped-circle', '波浪圆'],
  ['seal', '印章形'], ['star', '星形'], ['triangle', '三角形'], ['vertical-pill', '竖胶囊'],
  ['horizontal-pill', '横胶囊'], ['tinplate-circle', '马口铁 · 圆'], ['tinplate-oval', '马口铁 · 椭圆'],
  ['tinplate-rectangle', '马口铁 · 矩形'], ['tinplate-heart', '马口铁 · 爱心'], ['tinplate-cat', '马口铁 · 猫'],
].map(([value, label]) => ({ value, label }))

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
  placement?: Box; confirming?: boolean; attachmentError?: string; onAttachmentComplete: () => void; onRoundPreset: () => void;
  onOptions: (change: Partial<ImageEditOptions>) => void; onBackground: (change: Partial<Background>) => void;
  onImportLayer: (kind: 'background' | 'mask') => void; onRemoveMask: () => void; busy: boolean;
}

export default function ImageEditInspector({ tab, options, background, mask, point, placement, confirming, attachmentError, onAttachmentComplete, onRoundPreset, onOptions, onBackground, onImportLayer, onRemoveMask, busy }: Props) {
  function field<K extends keyof ImageEditOptions>(key: K, label: string, config: { min?: number; max?: number; step?: number; optional?: boolean } = {}) {
    return <NumberField label={label} value={options[key] as number | null} {...config}
      onChange={value => { if (value !== null || config.optional) onOptions({ [key]: value }) }} />
  }
  if (tab === 'canvas') return <Collapse ghost size="small" className="order-image-outline"
    expandIcon={({ isActive }) => isActive ? <ChevronDown size={15} /> : <ChevronRight size={15} />} items={[{
    key: 'outline', label: <h2>巡边</h2>, children: <div className="order-image-outline-fields">
      <label>轮廓形状<Select aria-label="轮廓形状" value={options.outlineShape} options={outlineShapes} onChange={outlineShape => onOptions({ outlineShape, position: null })} /></label>
      <div className="order-image-fields">{field('widthMm', '图稿宽度（mm）', { min: 0 })}{field('heightMm', '图稿高度（mm）', { min: 0 })}</div>
      <div className="order-image-fields">{field('targetWidthMm', '成品宽度（mm）', { min: 0, optional: true })}{field('targetHeightMm', '成品高度（mm）', { min: 0, optional: true })}</div>
      <div className="order-image-fields">{field('imageOffsetXMm', '图稿 X 偏移（mm）')}{field('imageOffsetYMm', '图稿 Y 偏移（mm）')}</div>
      <div className="order-image-fields">{field('outlineOffsetMm', '巡边外扩（mm）')}{field('alphaThreshold', 'Alpha 阈值', { min: 0, max: 255, step: 1 })}</div>
      <div className="order-image-fields">{field('toolDiameterMm', '刀具直径（mm）', { min: 0 })}{field('smoothingMm', '平滑量（mm）', { min: 0, step: 0.01 })}</div>
      <div className="order-image-fields">{field('strokeWidthMm', '切割线宽（mm）', { min: 0, max: 10, step: 0.001 })}
        <ColorField label="切割线颜色" value={options.strokeColor} onChange={strokeColor => onOptions({ strokeColor })} /></div>
      {options.outlineShape.startsWith('tinplate-') && <div className="order-image-fields">
        {field('tinplateCutOffsetMm', '裁切偏移（mm）', { min: 0 })}{field('tinplateBleedOffsetMm', '出血偏移（mm）', { min: 0 })}
      </div>}
    </div>,
  }]} />
  if (tab === 'holes') return <>
    <h2>孔与插口</h2>
    {options.mode === 'roundHole' && options.holeDiameterMm > 0 && <section className="order-image-hole-presets" aria-label="重置孔位">
      <h3>重置孔位</h3>
      <div className="order-image-hole-positions">
        {positionPresets.map(({ label, yRatio }, index) => {
          const Icon = [ArrowUpToLine, Crosshair, ArrowDownToLine][index]
          return <Button key={label} icon={<Icon size={16} />} aria-label={`重置孔位：${label}`}
            onClick={() => onOptions({ position: positionPreset(options, yRatio, placement) })}>{label}</Button>
        })}
      </div>
    </section>}
    {options.mode !== 'outline' && <>
      <div className="order-image-fields">
        <CoordinateField label="位置 X（mm）" value={point?.x} onChange={x => { if (point) onOptions({ position: { x, y: point.y } }) }} />
        <CoordinateField label={options.mode === 'standee' ? '吸附 Y（mm）' : '位置 Y（mm）'}
          value={point?.y} disabled={options.mode === 'standee'}
          onChange={y => { if (point) onOptions({ position: { x: point.x, y } }) }} />
      </div>
      <Button onClick={() => onOptions({ position: null })}>恢复自动位置</Button>
    </>}
    <h3>圆孔</h3>
    <Button className="order-image-attachment-preset" icon={<Circle size={16} />}
      aria-pressed={options.mode === 'roundHole' && options.holeDiameterMm === roundPreset.holeDiameterMm && options.holeOuterDiameterMm === roundPreset.holeOuterDiameterMm}
      disabled={busy} onClick={onRoundPreset}>
      标准圆孔 <small>ϕ 3.5 / 7 mm</small>
    </Button>
    <div className="order-image-fields">{field('holeDiameterMm', '内径（mm）', { min: 0 })}{field('holeOuterDiameterMm', '外径（mm）', { min: 0, optional: true })}</div>
    {field('holeEdgeClearanceMm', '孔／插口边距（mm）', { min: 0 })}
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

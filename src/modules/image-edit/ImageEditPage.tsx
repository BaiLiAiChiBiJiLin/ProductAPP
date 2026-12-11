import { Alert, Button, Dropdown, Popconfirm, Segmented, Select, message } from 'antd'
import { Crosshair, Download, FolderOpen, Image, Layers, Plus, Scan, X } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import ModulePage from '../../components/ModulePage'
import ImageEditCanvas from './ImageEditCanvas'
import ImageEditInspector from './ImageEditInspector'
import { desktopImageEditService, exportLabel } from './imageEditService'
import { initialBackground, initialOptions, processingModes, settingsError } from './imageEditSettings'
import { attachmentGeometry, positionPreset, roundPreset } from './attachmentGeometry'
import type { Background, EditTab, ExportKind, ImageEditOptions, ImageEditService, ImportedArtwork, ProcessedArtwork, ProcessMode } from './types'
import './image-edit.css'

type Artwork = {
  source: ImportedArtwork
  settings: ImageEditOptions
  settingsRevision: number
  attachmentDraft?: Partial<ImageEditOptions>
  background: Background
  mask?: ImportedArtwork
}
type Preview = { id: number; url: string }
type Result = { id: number; key: string; output?: ProcessedArtwork; error?: string }

const tabs: { value: EditTab; label: React.ReactNode }[] = [
  { value: 'canvas', label: <><Scan size={15} />画布</> },
  { value: 'holes', label: <><Crosshair size={15} />孔/插口</> },
  { value: 'background', label: <><Image size={15} />背景</> },
  { value: 'whiteInk', label: <><Layers size={15} />白墨</> },
]
const emptyOptions = initialOptions({ widthPx: 1, heightPx: 1 })
const emptyGeometry: ProcessedArtwork['baseGeometry'] = []

function assetRevisions({ source, mask, background }: Artwork) {
  return [source.revision, ...(mask ? [mask.revision] : []), ...(background.image ? [background.image.revision] : [])]
}

export default function ImageEditPage({ service = desktopImageEditService }: { service?: ImageEditService }) {
  const [notice, noticeContext] = message.useMessage()
  const modeControlId = useId()
  const [items, setItems] = useState<Artwork[]>([])
  const [selected, setSelected] = useState<number>()
  const [tab, setTab] = useState<EditTab>('canvas')
  const [importMode, setImportMode] = useState<ProcessMode>('outline')
  const [attachmentEditing, setAttachmentEditing] = useState(true)
  const [confirmingAttachment, setConfirmingAttachment] = useState<number>()
  const [artworkPreview, setArtworkPreview] = useState<Preview>()
  const [backgroundPreview, setBackgroundPreview] = useState<Preview>()
  const [result, setResult] = useState<Result>()
  const [lastPreview, setLastPreview] = useState<{ id: number; output: ProcessedArtwork }>()
  const [retry, setRetry] = useState(0)
  const [busy, setBusy] = useState<'import' | 'layer' | 'export' | 'remove'>()
  const [progress, setProgress] = useState<{ done: number; total: number }>()
  const queue = useRef(Promise.resolve())
  const previewQueue = useRef(Promise.resolve())
  const selectedItem = items.find(item => item.source.revision === selected)
  const settings = selectedItem?.settings
  const settingsRevision = selectedItem?.settingsRevision
  const backgroundId = selectedItem?.background.image?.revision
  const validation = settings ? settingsError(settings) : ''
  const serializedOptions = settings ? JSON.stringify({ ...settings, whiteInkOpacity: 0.38 }) : ''
  const processKey = `${settingsRevision ?? 0}:${serializedOptions}`
  const available = service.available()
  const importing = busy === 'import'
  const currentResult = result?.id === selected && result?.key === processKey ? result : undefined
  const output = lastPreview?.id === selected ? lastPreview?.output : undefined
  const baseGeometry = output?.baseGeometry ?? emptyGeometry
  const attachment = useMemo(() => attachmentGeometry(baseGeometry), [baseGeometry])
  const draft = selectedItem?.attachmentDraft
  const attachmentOptions = settings ? { ...settings, ...draft } : emptyOptions
  const attachmentError = draft ? settingsError(attachmentOptions) : ''
  const defaultPoint = positionPreset(attachmentOptions, attachmentOptions.mode === 'standee' ? 1 : 0.13, output?.placement)
  const position = draft?.position === null ? defaultPoint : draft?.position
    ?? (currentResult?.output?.holes[0] && attachmentOptions.mode === settings?.mode ? currentResult.output.holes[0] : settings?.position)
    ?? defaultPoint
  const holeHandle = tab !== 'holes' || attachmentOptions.mode === 'outline' || (attachmentOptions.mode === 'roundHole' && attachmentOptions.holeDiameterMm <= 0)
    ? undefined : attachment.position(attachmentOptions, position)
  const confirming = confirmingAttachment === selected && selected !== undefined && !currentResult && !validation

  useEffect(() => {
    if (selected === undefined) return
    let cancelled = false
    previewQueue.current = previewQueue.current.then(async () => {
      if (cancelled) return
      try {
        const url = await service.loadPreview(selected)
        if (!cancelled) setArtworkPreview({ id: selected, url })
      } catch (error) {
        if (!cancelled) void notice.error(String(error))
      }
    })
    return () => { cancelled = true }
  }, [selected, service, notice])

  useEffect(() => {
    if (backgroundId === undefined) return
    let cancelled = false
    previewQueue.current = previewQueue.current.then(async () => {
      if (cancelled) return
      try {
        const url = await service.loadPreview(backgroundId)
        if (!cancelled) setBackgroundPreview({ id: backgroundId, url })
      } catch (error) {
        if (!cancelled) void notice.error(String(error))
      }
    })
    return () => { cancelled = true }
  }, [backgroundId, service, notice])

  useEffect(() => {
    if (selected === undefined || !serializedOptions || validation || importing) return
    let cancelled = false
    const timer = window.setTimeout(() => {
      queue.current = queue.current.then(async () => {
        if (cancelled) return
        try {
          const output = await service.processArtwork(selected, JSON.parse(serializedOptions) as ImageEditOptions)
          if (!cancelled) {
            setResult({ id: selected, key: processKey, output })
            setLastPreview({ id: selected, output })
          }
        } catch (error) {
          if (!cancelled) setResult({ id: selected, key: processKey, error: String(error) })
        }
      })
    }, 250)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [selected, service, processKey, serializedOptions, validation, retry, importing])

  function update(id: number, change: (item: Artwork) => Artwork) {
    setItems(current => current.map(item => item.source.revision === id ? change(item) : item))
  }

  function updateOptions(id: number, change: Partial<ImageEditOptions>) {
    const affectsOutput = Object.keys(change).some(key => key !== 'whiteInkOpacity')
    update(id, item => ({
      ...item,
      settings: { ...item.settings, ...change },
      settingsRevision: affectsOutput ? item.settingsRevision + 1 : item.settingsRevision,
    }))
  }

  function editAttachment(change: Partial<ImageEditOptions>) {
    if (selected === undefined) return
    setAttachmentEditing(true)
    update(selected, item => ({
      ...item, attachmentDraft: { ...item.attachmentDraft, ...change },
    }))
  }

  function commitAttachment(change: Partial<ImageEditOptions>) {
    if (selected === undefined) return
    setAttachmentEditing(false)
    setConfirmingAttachment(selected)
    update(selected, item => ({
      ...item, settings: { ...item.settings, ...change },
      attachmentDraft: undefined, settingsRevision: item.settingsRevision + 1,
    }))
  }

  function completeAttachment() {
    if (attachmentError) return
    if (!draft) { setAttachmentEditing(false); return }
    commitAttachment({ ...draft, position: holeHandle ? { x: holeHandle.x, y: holeHandle.y } : null })
  }

  function changeArtworkMode(mode: ProcessMode) {
    if (mode === attachmentOptions.mode) return
    const restoreRoundHole = mode === 'roundHole' && attachmentOptions.holeDiameterMm === 0
    commitAttachment({ ...draft, ...(restoreRoundHole ? roundPreset : {}), mode, position: null })
  }

  function applyRoundPreset() {
    const next = { ...attachmentOptions, ...roundPreset, mode: 'roundHole' as const }
    if (!draft && attachmentOptions.mode === 'roundHole' && attachmentOptions.holeDiameterMm === roundPreset.holeDiameterMm
      && attachmentOptions.holeOuterDiameterMm === roundPreset.holeOuterDiameterMm) return
    const preferred = attachmentOptions.mode === 'roundHole' && holeHandle ? holeHandle : positionPreset(next, 0.13, output?.placement)
    const { x, y } = attachment.position(next, preferred)
    commitAttachment({ ...roundPreset, mode: 'roundHole', position: { x, y } })
  }

  async function importArtworks() {
    setBusy('import')
    try {
      const paths = await service.selectFiles('artwork')
      if (!paths.length) return
      setResult(undefined)
      let failures = 0
      let lastFailure = ''
      setProgress({ done: 0, total: paths.length })
      for (const [index, path] of paths.entries()) {
        try {
          const source = await service.importArtwork(path)
          setItems(current => [...current, { source, settings: initialOptions(source, importMode), settingsRevision: 0, background: initialBackground }])
          setSelected(current => current ?? source.revision)
        } catch (error) {
          failures += 1
          lastFailure = `${path.split(/[\\/]/).at(-1)}：${String(error)}`
        } finally {
          setProgress({ done: index + 1, total: paths.length })
        }
      }
      if (failures) void notice.error(`${failures} 张图稿导入失败。${lastFailure}`)
    } catch (error) {
      void notice.error(String(error))
    } finally {
      setProgress(undefined)
      setBusy(undefined)
    }
  }

  async function removeItems(remove: Artwork[]) {
    setBusy('remove')
    try {
      await service.removeArtworks(remove.flatMap(assetRevisions))
      const removed = new Set(remove.map(item => item.source.revision))
      const rest = items.filter(item => !removed.has(item.source.revision))
      setItems(rest)
      setSelected(current => removed.has(current ?? -1) ? rest[Math.min(items.findIndex(item => item.source.revision === current), rest.length - 1)]?.source.revision : current)
      if (result && removed.has(result.id)) setResult(undefined)
      if (lastPreview && removed.has(lastPreview.id)) setLastPreview(undefined)
      if (artworkPreview && removed.has(artworkPreview.id)) setArtworkPreview(undefined)
      if (backgroundPreview && remove.some(item => item.background.image?.revision === backgroundPreview.id)) setBackgroundPreview(undefined)
    } catch (error) {
      void notice.error(String(error))
    } finally {
      setBusy(undefined)
    }
  }

  async function importLayer(kind: 'background' | 'mask') {
    if (!selectedItem) return
    const { source, background, mask } = selectedItem
    setBusy('layer')
    try {
      const [path] = await service.selectFiles(kind)
      if (!path) return
      const layer = await service.importArtwork(path)
      if (kind === 'mask' && (layer.widthPx !== source.widthPx || layer.heightPx !== source.heightPx)) {
        await service.removeArtworks([layer.revision])
        throw new Error(`蒙版尺寸须为 ${source.widthPx} × ${source.heightPx} px`)
      }
      const previous = kind === 'mask' ? mask : background.image
      if (previous) await service.removeArtworks([previous.revision])
      update(source.revision, item => kind === 'mask'
        ? { ...item, mask: layer, settings: { ...item.settings, whiteInk: true, maskRevision: layer.revision } }
        : { ...item, background: { ...item.background, mode: 'image', image: layer } })
    } catch (error) {
      void notice.error(String(error))
    } finally {
      setBusy(undefined)
    }
  }

  async function removeMask() {
    if (!selectedItem?.mask) return
    setBusy('remove')
    try {
      await service.removeArtworks([selectedItem.mask.revision])
      update(selectedItem.source.revision, item => ({ ...item, mask: undefined, settings: { ...item.settings, maskRevision: undefined } }))
    } catch (error) {
      void notice.error(String(error))
    } finally {
      setBusy(undefined)
    }
  }

  const exportKinds: ExportKind[] = ['artwork']
  if (currentResult?.output && !validation && !draft) exportKinds.push('cutline')
  if (currentResult?.output?.whiteInkDataUrl && !validation && !draft) exportKinds.push('whiteInkBase', 'whiteInkContracted')

  async function exportArtwork(kind: ExportKind) {
    if (!selectedItem) return
    const { source, background } = selectedItem
    const revision = kind === 'artwork' ? source.revision : currentResult?.output?.revision
    if (revision === undefined) return
    setBusy('export')
    try {
      if (await service.exportArtwork(source.revision, revision, kind, source.fileName, background)) void notice.success('图稿已导出')
    } catch (error) {
      void notice.error(String(error))
    } finally {
      setBusy(undefined)
    }
  }

  return <ModulePage title="订单图片编辑"
    actions={<div className="order-image-actions">
      <Button type="primary" icon={<FolderOpen size={16} />} loading={importing} disabled={!available || Boolean(busy)}
        onClick={() => void importArtworks()}>导入图稿</Button>
      <Dropdown menu={{ items: exportKinds.map(kind => ({ key: kind, label: exportLabel(kind), onClick: () => void exportArtwork(kind) })) }}
        trigger={['click']} disabled={!selectedItem || Boolean(busy)}>
        <Button icon={<Download size={16} />} loading={busy === 'export'}>导出</Button>
      </Dropdown>
    </div>}
    notice={!available && <Alert type="info" showIcon message="请在 PrintFlow Windows 桌面端打开图稿编辑器" />}
    footer={selectedItem && <span>{selectedItem.source.fileName} · {selectedItem.source.widthPx} × {selectedItem.source.heightPx} px · {items.length} 张图稿</span>}
  >
    {noticeContext}
    <div className="order-image-workspace">
      <section className="order-image-preview" aria-label="图稿预览">
        <div className="order-image-preview-tabs">
          <Segmented options={tabs} value={tab} onChange={tab => {
            setTab(tab)
            if (tab === 'holes') setAttachmentEditing(true)
          }} />
          <div className="order-image-mode-controls">
            <span className="order-image-status" role="status">
              {progress ? `已处理 ${progress.done} / ${progress.total}` : selectedItem && !currentResult && !validation ? '正在更新预览…' : ''}
            </span>
            {selectedItem && <label>当前图
              <Select<ProcessMode> id={`${modeControlId}-artwork`} size="small" virtual={false} aria-label="当前图加工方式" value={attachmentOptions.mode}
                options={processingModes} disabled={Boolean(busy)} onChange={changeArtworkMode} />
            </label>}
            <label>导入默认
              <Select<ProcessMode> id={`${modeControlId}-import`} size="small" virtual={false} aria-label="导入默认加工方式" value={importMode}
                options={processingModes} disabled={importing} onChange={setImportMode} />
            </label>
          </div>
        </div>
        <ImageEditCanvas key={selected ?? 'empty'} tab={tab}
          artworkUrl={selectedItem && (artworkPreview?.id === selected ? artworkPreview?.url : selectedItem.source.thumbnailDataUrl)}
          backgroundUrl={backgroundPreview?.id === backgroundId ? backgroundPreview?.url : selectedItem?.background.image?.thumbnailDataUrl}
          options={tab === 'holes' ? attachmentOptions : settings ?? emptyOptions}
          background={selectedItem?.background ?? initialBackground} output={output}
          attachmentEditing={tab === 'holes' && (attachmentEditing || Boolean(draft) || confirming || Boolean(currentResult?.error))}
          holeHandle={holeHandle} positionHole={point => attachment.position(attachmentOptions, point)}
          onSelectHole={() => setAttachmentEditing(true)} onHole={position => editAttachment({ position })}
          onBackgroundMove={point => { if (selected !== undefined) update(selected, item => ({ ...item, background: { ...item.background, ...point } })) }}
          onArtworkMove={point => { if (selected !== undefined) updateOptions(selected, { imageOffsetXMm: point.x, imageOffsetYMm: point.y }) }} />
        <div className="order-image-filmstrip">
          <div className="order-image-thumbnails" aria-label="已上传图稿">
            {items.map(item => <div key={item.source.revision} className="order-image-thumb">
              <button type="button" className="order-image-thumb-select" title={item.source.fileName}
                aria-label={`打开 ${item.source.fileName}`} aria-pressed={item.source.revision === selected} onClick={() => {
                  if (item.source.revision !== selected) {
                    setResult(undefined)
                    setSelected(item.source.revision)
                    setAttachmentEditing(true)
                  }
                }}>
                <img src={item.source.thumbnailDataUrl} alt="" loading="lazy" draggable={false} />
              </button>
              <button type="button" className="order-image-thumb-remove" aria-label={`移除 ${item.source.fileName}`} disabled={Boolean(busy)} onClick={() => void removeItems([item])}><X size={12} /></button>
            </div>)}
            <Button shape="circle" title="添加图稿" aria-label="添加图稿" icon={<Plus size={19} />} disabled={Boolean(busy) || !available} onClick={() => void importArtworks()} />
          </div>
          {items.length > 0 && <Popconfirm title="清空所有已导入图稿？" description="会清除本次编辑的设置和预览。" okText="清空" cancelText="取消" onConfirm={() => void removeItems(items)} disabled={Boolean(busy)}>
            <Button type="text" size="small" disabled={Boolean(busy)}>清空全部</Button>
          </Popconfirm>}
        </div>
      </section>
      <section className="order-image-settings" aria-label="加工设置">
        {selectedItem ? <>
          <ImageEditInspector tab={tab} options={tab === 'holes' ? attachmentOptions : selectedItem.settings} background={selectedItem.background} mask={selectedItem.mask}
            point={holeHandle} placement={output?.placement} busy={Boolean(busy)} confirming={confirming}
            attachmentError={attachmentError} onAttachmentComplete={completeAttachment} onRoundPreset={applyRoundPreset}
            onOptions={change => tab === 'holes' ? editAttachment(change) : updateOptions(selectedItem.source.revision, change)}
            onBackground={change => update(selectedItem.source.revision, item => ({ ...item, background: { ...item.background, ...change } }))}
            onImportLayer={kind => void importLayer(kind)} onRemoveMask={() => void removeMask()} />
          {(validation || currentResult?.error || (tab === 'holes' && attachmentError)) && <Alert type="error" showIcon message={validation || currentResult?.error || attachmentError}
            action={!validation && !attachmentError && currentResult?.error && <Button size="small" onClick={() => { setResult(undefined); setRetry(value => value + 1) }}>重试</Button>} />}
        </> : <><h2>加工设置</h2><p className="order-image-hint">导入图稿后可调整加工参数。</p></>}
      </section>
    </div>
  </ModulePage>
}

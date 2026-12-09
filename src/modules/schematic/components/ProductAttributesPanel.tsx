import { useEffect, useMemo, useRef, useState, type SetStateAction } from 'react'
import { Alert, Button, InputNumber, Select, Switch, Tabs, Tooltip, message } from 'antd'
import AssetNotesEditor from './AssetNotesEditor'
import { getNoteImages, noteImagesPatch } from '../services/assetNotesService'
import type { Asset } from '../../../model'
import type { ProductConfig } from '../services/productConfigService'
import Loading from '../../../components/Loading'
import useProductConfigs from '../hooks/useProductConfigs'
import usePublicProductConfigs from '../hooks/usePublicProductConfigs'
import { PUBLIC_UNCATEGORIZED_CATEGORY } from '../services/publicProductOptionService'
import ProductOptionField from './ProductOptionField'
import CustomProductForm from './CustomProductForm'
import { availableOptionValues, applyAttributeValues, applyAttributeImages, dependentOptionNames, hasDifferentPrintDesign, isCatalogSizeOption, type ProductAttributePatch } from '../services/productOptionRules'
import { catalogConfirmationPatch, emptyAttributeDraft, readSelectionDraft } from '../services/attributeDraftService'
import { customProductPatch, emptyCustomProduct, loadCustomProductConfig, saveCustomProduct } from '../services/customProductService'
import { standeeQuantityNotice } from '../services/productSelectionNotice'
import { useProductGroup } from '../grouping/useProductGrouping'
import { groupingTrigger, sharedOptionNames, type GroupEditor } from '../grouping/productGrouping'
import ProductGroupGuide from '../grouping/ProductGroupGuide'
import { restoreProductGroup } from '../grouping/productGroupRestore'
import { orderAssetsByProductGroup } from '../services/productGroupOrdering'
import { useAttributePanelOverflow } from '../hooks/useAttributePanelOverflow'

type Props = { assets: Asset[]; batchId?: string; selectedAssetIds: Set<string>; onConfirmAttributes: (patch: ProductAttributePatch) => Promise<void>; disabled?: boolean; selectionHint?: string; allowGrouping?: boolean; showSelectionSummary?: boolean; arrangement?: boolean }
type ProductSource = 'local' | 'public'

function defaultCatalogSelection(product: NonNullable<ProductConfig>) {
  const attributes: Record<string, string> = {}
  const images: Record<string, string> = {}
  // Defaults may be dependent options, so resolve them in catalog order and
  // only keep a child when its parent default has already been selected.
  for (const option of product.options) {
    const parentName = option.linkedParent
    const selected = option.defaultValue ? option.values.find(value => value.name === option.defaultValue) : undefined
    if (!selected || (parentName && attributes[parentName] !== undefined && !selected.parentValues.some(parent => parent.trim().toLowerCase() === attributes[parentName]!.trim().toLowerCase()))) continue
    if (parentName && attributes[parentName] === undefined) continue
    attributes[option.name] = selected.name
    const image = selected.image || option.image
    if (image) images[option.name] = image
  }
  return { attributes, images }
}

export default function ProductAttributesPanel({ assets, batchId, selectedAssetIds, onConfirmAttributes, disabled = false, selectionHint, allowGrouping = true, showSelectionSummary = true, arrangement = false }: Props) {
  const { products: localProducts, loading, error: configError, refreshing, refresh } = useProductConfigs(!arrangement)
  const { products: publicProducts, loading: publicLoading, error: publicConfigError, refreshing: publicRefreshing, refresh: refreshPublic } = usePublicProductConfigs()
  const products = useMemo(() => [...localProducts, ...publicProducts], [localProducts, publicProducts])
  const grouping = useProductGroup()
  const session = allowGrouping ? grouping?.session : undefined
  const selected = useMemo(() => {
    const byId = new Map(assets.map(asset => [asset.id, asset]))
    return [...selectedAssetIds].flatMap(id => { const asset = byId.get(id); return asset ? [asset] : [] })
  }, [assets, selectedAssetIds])
  const savedGroup = !session && selected.some(asset => asset.productGroupId)
    ? restoreProductGroup(assets, selected.find(asset => asset.productGroupId)!.id, products) : null
  const quantityLocked = Boolean(session
    ? session.trigger.kind !== 'free' && session.activeId !== session.leaderId
    : savedGroup && savedGroup.trigger.kind !== 'free')
  const productLocked = quantityLocked && !session?.editingSavedGroup
  const lockGroup = session ?? savedGroup
  const lockedOptions = lockGroup ? sharedOptionNames(lockGroup.editors[lockGroup.leaderId], products) : new Set<string>()
  const [notice, noticeContext] = message.useMessage()
  const [localMode, setMode] = useState<'existing' | 'custom'>('existing')
  const [productSource, setProductSource] = useState<ProductSource>(arrangement ? 'public' : 'local')
  const [publicCategoryId, setPublicCategoryId] = useState<string | undefined>(undefined)
  const [localDraft, setDraft] = useState(emptyAttributeDraft)
  const [localCustom, setCustom] = useState(emptyCustomProduct)
  const [backMirrorX, setBackMirrorX] = useState(true)
  const editor = session?.editors[session.activeId] ?? { mode: localMode, draft: localDraft, custom: localCustom }
  const { mode, draft, custom } = editor
  const [confirming, setConfirming] = useState(false)
  const [uploadingNote, setUploadingNote] = useState(false)
  const confirmingRef = useRef(false)
  const [error, setError] = useState('')
  const groupEntryRef = useRef<HTMLDivElement>(null)
  const overflowing = useAttributePanelOverflow(groupEntryRef)
  const selectionKey = `${session?.id ?? ''}:${selected.map(asset => asset.id).join('|')}`
  const [previousSelection, setPreviousSelection] = useState<string | null>(null)
  if (selectionKey !== previousSelection) {
    setPreviousSelection(selectionKey)
    setPublicCategoryId(undefined)
    setError('')
    setBackMirrorX(selected[0]?.backMirrorX ?? true)
    const cached = !arrangement && selected.length === 1 ? grouping?.readDraft(selected[0].id) : undefined
    const next = cached?.draft ?? readSelectionDraft(selected)
    if (cached) { setMode(cached.mode); setProductSource(cached.draft.productId.startsWith('public:') ? 'public' : 'local'); setDraft(cached.draft); setCustom(cached.custom) }
    else if (!session) {
      const isCustom = next.productId.startsWith('custom:')
      const isPublic = next.productId.startsWith('public:')
      setDraft(arrangement && !isCustom && !isPublic
        ? { ...next, productId: '', attributes: { QT: next.attributes.QT ?? '' }, images: {}, finishMatchDisabled: false }
        : next)
      setMode(isCustom ? 'custom' : 'existing')
      setProductSource(isPublic || arrangement ? 'public' : 'local')
      if (isCustom) setCustom({ id: Number(next.productId.slice(7)), name: selected[0]?.productName ?? '', size: next.attributes.Size ?? '', printOption: next.attributes['Print Option'] ?? '', finish: next.attributes.Finish ?? '', accessoryColor: next.attributes['Accessories Color'] ?? '', accessoryColorImage: next.images['Accessories Color'] ?? '', qt: next.attributes.QT?.trim() ? Number(next.attributes.QT) : null, attributes: { ...next.attributes }, attributeImages: { ...next.images }, finishMatchDisabled: Boolean(next.finishMatchDisabled) })
      else setCustom(emptyCustomProduct())
    }
  }
  useEffect(() => {
    if (session) { const panel = groupEntryRef.current?.closest('.upload-tab-content'); panel?.scrollTo({ top: panel.scrollHeight, behavior: 'smooth' }) }
  }, [session?.id])
  const changeEditor = (next: GroupEditor, mayStart = false) => {
    setMode(next.mode); setDraft(next.draft); setCustom(next.custom)
    if (next.mode === 'existing' && next.draft.productId.startsWith('public:')) setProductSource('public')
    else if (next.mode === 'existing' && next.draft.productId) setProductSource('local')
    if (session) grouping!.updateEditor(next, session.activeId)
    else {
      if (!arrangement && selected.length === 1) grouping?.rememberDraft(selected[0].id, next)
      if (allowGrouping && mayStart) grouping?.start(next, selected.map(asset => asset.id))
    }
  }
  const changeCustom = (value: SetStateAction<typeof custom>) => {
    const next = typeof value === 'function' ? value(custom) : value
    if (next.name !== custom.name) setBackMirrorX(true)
    // Check the complete custom editor on every change. A saved preset can
    // already be named 摇摇乐/照片夹, so comparing only the name change would
    // miss the first trigger after switching to the custom tab.
    const shouldStartGuide = Boolean(groupingTrigger({ ...editor, mode: 'custom', custom: next }, products))
    changeEditor({ ...editor, mode: 'custom', custom: next }, shouldStartGuide)
  }
  const product = products.find(item => item.id === draft.productId)
  const productTab = mode === 'custom' ? 'custom' : draft.productId ? draft.productId.startsWith('public:') ? 'public' : 'local' : productSource
  const publicCategories = useMemo(() => [...new Map(publicProducts.map(item => {
    const category = item.category ?? PUBLIC_UNCATEGORIZED_CATEGORY
    return [category.id, category] as const
  })).values()], [publicProducts])
  const inferredCategoryId = productTab === 'public' && product?.id.startsWith('public:')
    ? (product.category ?? PUBLIC_UNCATEGORIZED_CATEGORY).id
    : ''
  const requestedCategoryId = publicCategoryId === undefined ? inferredCategoryId : publicCategoryId
  const activeCategoryId = publicCategories.some(category => category.id === requestedCategoryId) ? requestedCategoryId : ''
  const tabProducts = productTab === 'public'
    ? publicProducts.filter(item => !activeCategoryId || (item.category ?? PUBLIC_UNCATEGORIZED_CATEGORY).id === activeCategoryId)
    : localProducts
  const selectPublicCategory = (id: string) => {
    setPublicCategoryId(id)
    if (id && draft.productId && (!product || (product.category ?? PUBLIC_UNCATEGORIZED_CATEGORY).id !== id)) {
      changeEditor({ ...editor, mode: 'existing', draft: { ...draft, productId: '', attributes: {}, images: {}, finishMatchDisabled: false } }, false)
    }
  }
  const selectProduct = (id: string) => {
    if (id !== draft.productId) setBackMirrorX(true)
    setProductSource(id.startsWith('public:') ? 'public' : 'local')
    if (id.startsWith('public:')) setPublicCategoryId(undefined)
    const selectedProduct = products.find(item => item.id === id)
    const defaults = selectedProduct ? defaultCatalogSelection(selectedProduct) : { attributes: {}, images: {} }
    const attributes = arrangement && draft.attributes.QT ? { ...defaults.attributes, QT: draft.attributes.QT } : defaults.attributes
    changeEditor({ ...editor, mode: 'existing', draft: { ...draft, productId: id, attributes, images: defaults.images, finishMatchDisabled: false } }, true)
  }
  const groupGuideTrigger = !session && !savedGroup && selected.length > 0 ? groupingTrigger(editor, products) : null
  const indexes = orderAssetsByProductGroup(assets).flatMap((asset, i) => selectedAssetIds.has(asset.id) ? [i + 1] : [])
  const contiguous = indexes.every((value, i) => i === 0 || value === indexes[i - 1] + 1)
  const selectionLabel = indexes.length === 0 ? '未选择图片' : indexes.length === 1 ? `选中了第 ${indexes[0]} 张图` : contiguous ? `选中了第 ${indexes[0]} 张图到第 ${indexes.at(-1)} 张图` : `选中了 ${indexes.map(i => `第 ${i} 张图`).join('，')}`
  const changeOption = (name: string, value: string, image?: string) => {
    const finishKey = /^(finish|工艺|表面)$/i.test(name.trim())
    const clearKeys = name === 'QT' ? [] : [...dependentOptionNames(product?.options ?? [], name), ...(finishKey ? ['Finish', '工艺', '表面'] : [])]
    const patch: ProductAttributePatch = { attribute: { key: name, value }, ...(name === 'QT' ? {} : { attributeImage: { key: name, url: image ?? '' }, clearAttributeKeys: clearKeys }) }
    const next = { ...editor, draft: { ...draft, attributes: applyAttributeValues(draft.attributes, patch), images: applyAttributeImages(draft.images, patch), ...(finishKey ? { finishMatchDisabled: !value } : {}) } }
    changeEditor(next, name !== 'QT')
    const content = standeeQuantityNotice(product, name, value, draft.attributes)
    if (content && !groupingTrigger(next, products)) void notice.info({ key: 'standee-quantity', content, duration: 5 })
  }
  const confirm = async () => {
    if (!selected.length || confirmingRef.current || disabled || uploadingNote) return
    if (mode === 'existing' && !product) { setError('请选择产品'); return }
    if (mode === 'custom' && !custom.name.trim()) { setError('请填写自定义产品名称'); return }
    if (session) { await grouping!.persist(true); return }
    confirmingRef.current = true
    setConfirming(true)
    setError('')
    try {
      let patch: ProductAttributePatch
      if (mode === 'custom') { const saved = await saveCustomProduct(custom); setCustom(saved); patch = { ...customProductPatch(saved), note: draft.note, noteFontSize: draft.noteFontSize, noteColor: draft.noteColor, ...noteImagesPatch(getNoteImages(draft)) } }
      else patch = catalogConfirmationPatch(draft, product!)
      if (arrangement) {
        const catalog = mode === 'custom' ? await loadCustomProductConfig() : product!
        patch.backMirrorX = hasDifferentPrintDesign(patch.attributes ?? {}, catalog.options) ? backMirrorX : null
      }
      await onConfirmAttributes(patch)
      grouping?.clearDrafts(selected.map(asset => asset.id))
    } catch (reason) { setError(`确认保存失败：${String(reason)}`) }
    finally { confirmingRef.current = false; setConfirming(false) }
  }
  const renderBackMirror = (attributes: Record<string, string>, catalog: ProductConfig) =>
    hasDifferentPrintDesign(attributes, catalog.options) && <label className="product-config-field">
      <span>背面水平翻转</span>
      <Switch aria-label="背面水平翻转" checked={backMirrorX} disabled={!selected.length} onChange={setBackMirrorX}/>
    </label>
  return <div className="image-attributes-panel" role="tabpanel">
    {noticeContext}
    {showSelectionSummary && <><div className="upload-panel-hint"><p>{selectionHint ?? '选择左侧图片修改属性，可多选可单选'}</p><p>{selectionHint ? '修改后点击确认保存。' : '点击单选，Ctrl 多选，Shift 连选；填写后点击确认保存。'}</p></div><div className="product-config-selected-count">{selectionLabel}</div></>}
    {allowGrouping && savedGroup && <div className="product-group-edit-entry"><span>{savedGroup.trigger.kind === 'free' ? '已加入自由图片组，可单独修改这组中的任意图片。' : '已加入产品组，可单独修改此图属性。产品和立牌数量请在组内修改。'}</span><Button disabled={disabled || confirming || selected.length !== 1} onClick={() => grouping?.resumeGroup(selected[0].id)}>编辑组合</Button></div>}
    {allowGrouping && !savedGroup && !session && selected.length > 0 && <div className="product-group-edit-entry"><span>{groupGuideTrigger ? `当前${groupGuideTrigger.label}支持多图分组引导。` : '组合时先选完图片再选产品'}</span><Button disabled={disabled || confirming || grouping?.saving} onClick={() => grouping?.start(editor, selected.map(asset => asset.id), !groupGuideTrigger, selected.some(asset => asset.attributesConfirmed))}>图片组合</Button></div>}
    {session?.editingSavedGroup && session.trigger.kind !== 'free' && <p className="upload-panel-hint">更换产品会应用到整组并清空旧产品选项，QT 和备注保留。</p>}
    <fieldset className="attribute-edit-fields" disabled={disabled || confirming || grouping?.saving} inert={disabled || confirming || grouping?.saving}>
      <Tabs activeKey={productTab} className="product-attribute-mode-tabs" onChange={key => {
        setBackMirrorX(true)
        if (key === 'custom') {
          const nextEditor = { ...editor, mode: 'custom' as const }
          changeEditor(nextEditor, Boolean(groupingTrigger(nextEditor, products)))
          return
        }
        if (key === 'public' && productTab !== 'public') setPublicCategoryId(undefined)
        setProductSource(key as ProductSource)
        const nextEditor = { ...editor, mode: 'existing' as const, draft: productTab === key ? draft : { ...draft, productId: '', attributes: {}, images: {}, finishMatchDisabled: false } }
        changeEditor(nextEditor, false)
      }} items={[...(arrangement ? [] : [{ key: 'local', label: '已有产品', disabled: productLocked }]), { key: 'public', label: '公共产品', disabled: productLocked }, { key: 'custom', label: '自定义', disabled: productLocked }]}/>
      <div hidden={productTab !== 'local' && productTab !== 'public'}>
        {(productTab === 'public' ? publicLoading : loading) && <Loading size="small" text="正在加载产品选项…"/>}
        {productTab === 'local' && (configError || (!loading && !localProducts.length)) && <Alert type="warning" showIcon
          message={localProducts.length ? '产品配置更新失败，当前使用本地缓存' : '产品配置不可用'}
          description={<><div>{configError || '本地没有可用的产品配置，请刷新从接口重新获取。'}</div><Button style={{ marginTop: 8 }} disabled={refreshing || loading} icon={refreshing ? <Loading size="small" inline/> : undefined} onClick={() => void refresh()}>{refreshing ? '正在刷新…' : '刷新产品配置'}</Button></>}/>} 
        {productTab === 'public' && (publicConfigError || (!publicLoading && !publicProducts.length)) && <Alert type="warning" showIcon
          message={publicProducts.length ? '公共产品更新失败，当前使用本地缓存' : '公共产品配置不可用'}
          description={<><div>{publicConfigError || '公共产品缓存尚未准备好，请稍后重试。'}</div><Button style={{ marginTop: 8 }} disabled={publicRefreshing || publicLoading} icon={publicRefreshing ? <Loading size="small" inline/> : undefined} onClick={() => void refreshPublic()}>{publicRefreshing ? '正在刷新…' : '刷新公共产品'}</Button></>}/>}
        <div className="product-config-form">
          {productTab === 'public' && <label className="product-config-field"><span>产品大类</span><Select aria-label="产品大类" showSearch optionFilterProp="label" disabled={!selected.length || publicLoading || productLocked} value={activeCategoryId} options={[{ value: '', label: '全部产品' }, ...publicCategories.map(category => ({ value: category.id, label: category.title }))]} onChange={selectPublicCategory}/></label>}
          <label className="product-config-field"><span>{productTab === 'public' ? '具体产品' : '产品'}</span><Select aria-label={productTab === 'public' ? '具体产品' : '产品'} showSearch optionFilterProp="label" disabled={!selected.length || (productTab === 'public' ? publicLoading : loading) || productLocked} placeholder="请选择产品" value={tabProducts.some(item => item.id === product?.id) ? product?.id : undefined} options={tabProducts.map(item => ({ value: item.id, label: item.title }))} onChange={selectProduct}/></label>
          {product?.options.filter(option => !isCatalogSizeOption(option)).map(option => { const values = availableOptionValues(option, draft.attributes); const value = draft.attributes[option.name] ?? (option.name.trim().toLowerCase() === 'finish' ? draft.attributes['工艺'] : undefined); const image = draft.images[option.name] ?? (option.name.trim().toLowerCase() === 'finish' ? draft.images['工艺'] : undefined); return values.length ? <ProductOptionField key={`${product.id}:${option.name}`} option={option} values={values} value={value} imageOverride={image} disabled={!selected.length || (quantityLocked && lockedOptions.has(option.name))} onChange={(nextValue, nextImage) => changeOption(option.name, nextValue, nextImage)}/> : null })}
          {arrangement && productTab === 'public' && product && renderBackMirror(draft.attributes, product)}
          <label className="product-config-field"><span>QT（数量）</span><InputNumber aria-label="QT（数量）" disabled={!selected.length} min={0} max={2147483647} precision={0} value={draft.attributes.QT ? Number(draft.attributes.QT) : undefined} onChange={value => changeOption('QT', value == null ? '' : String(value))}/></label>
        </div>
      </div>
      <div hidden={mode !== 'custom'}><CustomProductForm draft={custom} onDraftChange={changeCustom} productLocked={productLocked} renderBackMirror={arrangement ? renderBackMirror : undefined}/></div>
      <AssetNotesEditor assets={selected.map(asset => ({ ...asset, note: draft.note, noteFontSize: draft.noteFontSize, noteColor: draft.noteColor, ...noteImagesPatch(getNoteImages(draft)) }))} onUploadingChange={setUploadingNote} onAssign={patch => changeEditor({ ...editor, draft: { ...draft, ...(patch.note !== undefined ? { note: patch.note } : {}), ...(patch.noteFontSize !== undefined ? { noteFontSize: patch.noteFontSize } : {}), ...(patch.noteColor !== undefined ? { noteColor: patch.noteColor } : {}), ...(patch.noteImages !== undefined || patch.noteImage !== undefined ? noteImagesPatch(getNoteImages(patch)) : {}) } })}/>
    </fieldset>
    {error && <div role="alert" className="product-config-error">{error}</div>}
    <ProductGroupGuide assets={assets} batchId={batchId}/>
    {!session && selected.length === 1 && grouping?.isPending(selected[0].id) && <p role="status" className="product-group-pending">这张图片的分组已保存，属性尚未确认，请点击“确认”保存。</p>}
    <div ref={groupEntryRef} className={`attribute-confirm ${overflowing ? 'has-scroll-shadow' : ''}`}>{session && <Tooltip title="取消选择并退出引导，保留已保存内容，放弃尚未保存的修改"><Button disabled={disabled || confirming || uploadingNote || grouping?.saving} onClick={() => grouping!.cancelGuide()}>退出引导</Button></Tooltip>}<Button type="primary" disabled={!selected.length || disabled || confirming || uploadingNote || grouping?.saving} icon={confirming || grouping?.saving ? <Loading size="small" inline/> : undefined} onClick={() => void confirm()}>{confirming || grouping?.saving ? '正在保存…' : '确认'}</Button></div>
  </div>
}

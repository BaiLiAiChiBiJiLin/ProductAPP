import { useEffect, useMemo, useState } from 'react'
import { Alert, Button, Checkbox, Empty, Input, Radio, Tag } from 'antd'
import { ChevronDown, ChevronRight, RefreshCw, RotateCcw, Search } from 'lucide-react'
import Loading from '../../components/Loading'
import usePublicProductConfigs from '../schematic/hooks/usePublicProductConfigs'
import { PUBLIC_UNCATEGORIZED_CATEGORY } from '../schematic/services/publicProductOptionService'
import type { ProductConfig } from '../schematic/services/productConfigService'
import {
  normalizeCmykProductId,
  readCmykBackConfig,
  resetCmykBackConfig,
  setProductBackCmykEnabled,
  subscribeCmykBackConfig,
} from '../imposition/cmykBackConfig'

type Props = { active: boolean; disabled: boolean }
type FilterMode = 'all' | 'enabled' | 'omitted'

type CategoryGroup = {
  id: string
  title: string
  products: ProductConfig[]
}

export default function CmykFourColorSettingsPanel({ active, disabled }: Props) {
  const { products, loading, error, refreshing, refresh } = usePublicProductConfigs(active)
  const [omittedIds, setOmittedIds] = useState<string[]>(() => readCmykBackConfig().omittedProductIds)
  const [query, setQuery] = useState('')
  const [filterMode, setFilterMode] = useState<FilterMode>('all')
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set())

  useEffect(() => {
    setOmittedIds(readCmykBackConfig().omittedProductIds)
    return subscribeCmykBackConfig(() => setOmittedIds(readCmykBackConfig().omittedProductIds))
  }, [])

  const omittedSet = useMemo(() => new Set(omittedIds), [omittedIds])

  const categories = useMemo<CategoryGroup[]>(() => {
    const groups = new Map<string, CategoryGroup>()
    for (const product of products) {
      const category = product.category ?? PUBLIC_UNCATEGORIZED_CATEGORY
      const existing = groups.get(category.id)
      if (existing) existing.products.push(product)
      else groups.set(category.id, { id: category.id, title: category.title, products: [product] })
    }
    return [...groups.values()]
  }, [products])

  const isEnabled = (productId: string) => !omittedSet.has(normalizeCmykProductId(productId))

  const totalCount = products.length
  const omittedCount = useMemo(
    () => products.filter(product => !isEnabled(product.id)).length,
    [products, omittedSet],
  )
  const enabledCount = totalCount - omittedCount

  const visibleCategories = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    return categories.flatMap<CategoryGroup>(group => {
      const categoryMatched = keyword ? group.title.toLowerCase().includes(keyword) : true
      const filteredProducts = group.products.filter(product => {
        const enabled = isEnabled(product.id)
        if (filterMode === 'enabled' && !enabled) return false
        if (filterMode === 'omitted' && enabled) return false
        if (!keyword) return true
        return categoryMatched || product.title.toLowerCase().includes(keyword)
      })
      return filteredProducts.length ? [{ ...group, products: filteredProducts }] : []
    })
  }, [categories, query, filterMode, omittedSet])

  const autoExpand = query.trim().length > 0 || filterMode === 'omitted'
  const isCategoryExpanded = (categoryId: string) => autoExpand || expandedIds.has(categoryId)
  const allVisibleExpanded = visibleCategories.length > 0 && visibleCategories.every(group => isCategoryExpanded(group.id))

  const toggleCategoryExpanded = (categoryId: string) => {
    setExpandedIds(current => {
      const next = new Set(current)
      if (next.has(categoryId)) next.delete(categoryId)
      else next.add(categoryId)
      return next
    })
  }

  const toggleAllExpanded = () => {
    if (allVisibleExpanded) {
      setExpandedIds(new Set())
    } else {
      setExpandedIds(new Set(visibleCategories.map(group => group.id)))
    }
  }

  const toggleProduct = (productId: string, checked: boolean) => {
    if (disabled) return
    setOmittedIds(setProductBackCmykEnabled([productId], checked).omittedProductIds)
  }

  const toggleCategory = (groupProducts: readonly ProductConfig[], checked: boolean) => {
    if (disabled) return
    setOmittedIds(setProductBackCmykEnabled(groupProducts.map(item => item.id), checked).omittedProductIds)
  }

  const restoreAll = () => {
    if (disabled) return
    setOmittedIds(resetCmykBackConfig().omittedProductIds)
  }

  return <section className="cmyk-settings" hidden={!active} aria-label="四色配置">
    <div className="cmyk-settings-header">
      <div>
        <h3>四色配置</h3>
        <p>数据同步自生成示意图「公共产品」模块。默认全部勾选带背面四色；取消勾选后，对应产品在生产拼版导出 CMYK PDF 时将自动去除背面四色（保留正面四色与白墨），重新勾选即恢复。</p>
      </div>
      <div className="cmyk-settings-actions">
        <Button
          icon={<RefreshCw size={15}/>}
          loading={refreshing}
          disabled={disabled || loading || refreshing}
          onClick={() => void refresh()}
        >
          刷新公共产品
        </Button>
        <Button
          icon={<RotateCcw size={15}/>}
          disabled={disabled || omittedIds.length === 0}
          onClick={restoreAll}
        >
          恢复全部带四色
        </Button>
      </div>
    </div>

    {loading && !products.length ? (
      <div className="cmyk-settings-loading"><Loading text="正在读取公共产品列表…"/></div>
    ) : (
      <>
        {(error || (!loading && !products.length)) && (
          <Alert
            type="warning"
            showIcon
            message={products.length ? '公共产品更新失败，当前显示本地缓存' : '公共产品列表不可用'}
            description={error || '公共产品缓存尚未准备好，请点击右上角「刷新公共产品」重新获取。'}
          />
        )}

        {products.length > 0 && (
          <>
            <div className="cmyk-settings-toolbar">
              <Input
                className="cmyk-settings-search"
                aria-label="搜索产品大类或具体产品"
                placeholder="搜索产品大类或具体产品"
                prefix={<Search size={15}/>}
                allowClear
                disabled={disabled}
                value={query}
                onChange={event => setQuery(event.target.value)}
              />
              <Radio.Group
                size="small"
                optionType="button"
                buttonStyle="solid"
                disabled={disabled}
                value={filterMode}
                onChange={event => setFilterMode(event.target.value as FilterMode)}
                options={[
                  { value: 'all', label: `全部 (${totalCount})` },
                  { value: 'enabled', label: `带四色 (${enabledCount})` },
                  { value: 'omitted', label: `已去四色 (${omittedCount})` },
                ]}
              />
              {visibleCategories.length > 0 && !autoExpand && (
                <Button size="small" disabled={disabled} onClick={toggleAllExpanded}>
                  {allVisibleExpanded ? '全部折叠' : '全部展开'}
                </Button>
              )}
              <div className="cmyk-settings-stats" role="status" aria-label="四色配置统计">
                <Tag color="blue">带四色 {enabledCount}/{totalCount}</Tag>
                {omittedCount > 0 && <Tag color="orange">已去背面四色 {omittedCount} 项</Tag>}
              </div>
            </div>

            {visibleCategories.length === 0 ? (
              <div className="cmyk-settings-empty">
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description={filterMode === 'omitted' && omittedCount === 0 ? '当前所有产品均已勾选带四色' : '没有匹配的产品大类或具体产品'}
                />
              </div>
            ) : (
              <div className="cmyk-settings-categories">
                {visibleCategories.map(group => {
                  const fullGroup = categories.find(item => item.id === group.id) ?? group
                  const checkedInGroup = fullGroup.products.filter(product => isEnabled(product.id)).length
                  const omittedInGroup = fullGroup.products.length - checkedInGroup
                  const allChecked = checkedInGroup === fullGroup.products.length
                  const indeterminate = checkedInGroup > 0 && checkedInGroup < fullGroup.products.length
                  const expanded = isCategoryExpanded(group.id)
                  return (
                    <article className={`cmyk-category-card${expanded ? ' is-expanded' : ''}`} key={group.id} aria-label={`产品大类 ${group.title}`}>
                      <header className="cmyk-category-header">
                        <div className="cmyk-category-left">
                          <Checkbox
                            checked={allChecked}
                            indeterminate={indeterminate}
                            disabled={disabled}
                            aria-label={`全选产品大类 ${group.title}`}
                            onChange={event => toggleCategory(fullGroup.products, event.target.checked)}
                          />
                          <button
                            type="button"
                            className="cmyk-category-toggle"
                            aria-expanded={expanded}
                            aria-label={`${expanded ? '折叠' : '展开'}产品大类 ${group.title}`}
                            onClick={() => toggleCategoryExpanded(group.id)}
                          >
                            {expanded ? <ChevronDown size={16}/> : <ChevronRight size={16}/>}
                            <strong className="cmyk-category-title">{group.title}</strong>
                          </button>
                        </div>
                        <button
                          type="button"
                          className="cmyk-category-meta"
                          tabIndex={-1}
                          onClick={() => toggleCategoryExpanded(group.id)}
                        >
                          <span>带四色 {checkedInGroup}/{fullGroup.products.length}</span>
                          {omittedInGroup > 0 && <Tag color="orange">已去 {omittedInGroup} 项</Tag>}
                        </button>
                      </header>
                      {expanded && (
                        <div className="cmyk-product-grid">
                          {group.products.map(product => {
                            const checked = isEnabled(product.id)
                            return (
                              <label
                                key={product.id}
                                className={`cmyk-product-item${checked ? '' : ' is-omitted'}`}
                                title={product.title}
                              >
                                <Checkbox
                                  checked={checked}
                                  disabled={disabled}
                                  aria-label={`${group.title} - ${product.title}`}
                                  onChange={event => toggleProduct(product.id, event.target.checked)}
                                />
                                <span className="cmyk-product-name">{product.title}</span>
                                {!checked && <Tag color="orange" className="cmyk-product-tag">去四色</Tag>}
                              </label>
                            )
                          })}
                        </div>
                      )}
                    </article>
                  )
                })}
              </div>
            )}
          </>
        )}
      </>
    )}
  </section>
}

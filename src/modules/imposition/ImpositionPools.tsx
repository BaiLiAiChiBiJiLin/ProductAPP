import { useEffect, useMemo, useRef, useState, useId } from 'react'
import { MAX_APPEND_THRESHOLD_PERCENT, MIN_APPEND_THRESHOLD_PERCENT } from './autoImpositionAppend'
import { setAppendUtilizationThresholdPercent, setAutoImpositionEnabled, useAutoImpositionState } from './autoImpositionStore'
import { taskPoolId } from './autoImpositionPools'
import { Alert, Button, Checkbox, Dropdown, Empty, Input, InputNumber, Modal, Pagination, Radio, Select, Spin, Switch, Table, Tabs, Tag, Tooltip, message } from 'antd'
import { ArrowDown, ArrowLeft, ArrowUp, ChevronRight, FolderPlus, HelpCircle, Layers, MoreHorizontal, Plus, RefreshCw, RotateCcw, Search, Settings2, Sparkles, Trash2, Pencil, Inbox } from 'lucide-react'
import ImpositionThumbnail from './ImpositionThumbnail'
import PoolCustomerPie from './PoolCustomerPie'
import PoolRuleDrawer from './PoolRuleDrawer'
import {
  autoClassifyPools,
  collectRuleFieldCatalog,
  hasActivePoolRule,
  hasEnabledPoolRules,
  hasPoolCategoryRules,
  movePoolPriority,
  summarizePoolRule,
  type PoolClassificationRule,
} from './impositionPoolRules'
import {
  getChildPools,
  getPoolDescendantIds,
  getPoolPath,
  loadPoolRecords,
  poolCustomers,
  poolImages,
  poolStorageKey,
  POOL_COLORS,
  POOL_COLOR_OPTIONS,
  readPools,
  recordsForPool,
  removePoolPromotingChildren,
  replacePoolImages,
  sanitizePools,
  UNASSIGNED_POOL,
  type ImpositionPool,
  type PoolImage,
} from './impositionPoolStore'
import type { ImpositionRecord } from './impositionRecords'
import './impositionPools.css'
import { invoke, storageMode } from '../../services/backend'
import usePublicProductConfigs from '../schematic/hooks/usePublicProductConfigs'
import { loadPublicProductConfigs } from '../schematic/services/publicProductOptionService'

type Props = { active: boolean; revision: number; onBack: () => void; onStart: (records: ImpositionRecord[]) => void }
const EMPTY_POOL_IMAGES: PoolImage[] = []
const poolPageSize = 8

type PoolEditor = { id?: string; name: string; color: ImpositionPool['color']; parentId?: string }

const slots = [
  [71,112,-15], [146,108,10], [220,112,19], [108,84,-11], [187,80,16],
  [53,77,-22], [236,72,18], [88,49,-12], [204,49,13], [147,37,4],
]

function PoolBasin({ images, number }: { images: PoolImage[]; number: number }) {
  const uid = useId()
  return <span className="pool-box" aria-label={images.length ? '池内真实图片预览' : '空池子'}>
    <svg viewBox="0 0 292 184" aria-hidden="true">
      <defs>
      <linearGradient id={`face${uid}`} x1="0" y1="0" x2=".1" y2="1">
      <stop stopColor="white" stopOpacity=".55"/><stop offset=".14" stopColor="rgba(var(--pool-rgb),.11)"/><stop offset=".85" stopColor="rgba(var(--pool-rgb),.34)"/><stop offset="1" stopColor="rgba(var(--pool-rgb),.5)"/></linearGradient>
      <linearGradient id={`glow${uid}`}><stop stopColor="white" stopOpacity=".66"/><stop offset=".4" stopColor="white" stopOpacity=".06"/><stop offset="1" stopColor="white" stopOpacity=".36"/></linearGradient>
      </defs>
      <ellipse cx="146" cy="163" rx="113" ry="9" fill="rgba(var(--pool-rgb),.26)" style={{ filter: 'blur(6px)' }}/>
      <g stroke="rgba(var(--pool-rgb),.65)" strokeLinejoin="round">
      <path fill="rgba(var(--pool-rgb),.12)" d="M8 75L31 44Q33 40 40 40H252Q258 40 261 44L284 75L264 153Q262 163 252 163H40Q30 163 28 153Z"/>
      <path fill="rgba(var(--pool-rgb),.16)" d="M33 44L50 133H242L259 44L284 75L261 158H31L8 75Z"/>
      <path fill="none" strokeWidth="5" stroke="rgba(var(--pool-rgb),.32)" d="M9 76L34 43H258L283 76"/>
      </g>
    </svg>
    {images.slice(0, slots.length).map((item, index) => {
      const [x, y, angle] = slots[index]
      return <span key={item.key} className="pool-sample" style={{
        left: `${x / 292 * 100}%`, top: `${y / 184 * 100}%`, zIndex: slots.length - index,
        transform: `translate(-50%, -50%) rotate(${angle}deg)`,
      }}><ImpositionThumbnail path={item.image.filePath} name={item.image.name}/></span>
    })}
    <svg viewBox="0 0 292 184" aria-hidden="true">
      <path d="M10 76H282L264 151Q262 164 249 164H43Q30 164 28 151Z" fill={`url(#face${uid})`} stroke="rgba(var(--pool-rgb),.85)" strokeWidth="1.6"/>
      <path d="M16 81H276L258 151Q257 158 248 158H44Q35 158 34 151Z" stroke="white" strokeOpacity=".86" fill={`url(#glow${uid})`}/>
      <path fill="#ffffff50" d="M65 82H100L56 157H40ZM110 82H120L76 157H66ZM225 82H248L204 157H181Z"/>
      <rect x="5" y="71" width="282" height="11" rx="5" fill="rgba(var(--pool-rgb),.42)" stroke="rgba(var(--pool-rgb),.8)"/>
      <path d="M10 74H282" stroke="white" strokeWidth="2.5" strokeLinecap="round"/>
      <rect x="103" y="105" width="86" height="29" rx="7" fill="#ffffffed" stroke="rgba(var(--pool-rgb),.7)"/>
      <text x="146" y="124" fontFamily="Arial" fontSize="13" letterSpacing="2" textAnchor="middle" fontWeight="bold" fill="#36577a">POOL {String(number).padStart(2, '0')}</text>
    </svg>
  </span>
}

export default function ImpositionPools({ active, revision, onBack, onStart }: Props) {
  const [messageApi, messageContext] = message.useMessage()
  const { products, error: catalogError, refreshing: catalogRefreshing, refresh: refreshCatalog } = usePublicProductConfigs(active)
  const { tasks, autoEnabled, appendThresholdPercent, pagination } = useAutoImpositionState()
  const runningTasks = tasks.filter(t => t.stage === 'running')
  const queuedTasks = tasks.filter(t => t.stage === 'queued')
  const runningPools = new Set(runningTasks.map(t => taskPoolId(t.jobs)))
  const queuedPools = new Set(queuedTasks.map(t => taskPoolId(t.jobs)))
  // Shared task pages can omit other workers' active tasks.
  const partialTasks = runningTasks.length < pagination.runningCount || queuedTasks.length < pagination.queuedCount
  const [showDetail, setShowDetail] = useState(false)
  const [saved] = useState(() => {
    try { return { pools: readPools(), storageKey: poolStorageKey(), error: '' } }
    catch (reason) { return { pools: [], storageKey: '', error: `读取拼版池配置失败：${String(reason)}。请检查本地存储后重新进入页面。` } }
  })
  const [records, setRecords] = useState<ImpositionRecord[]>([])
  const [pools, setPools] = useState<ImpositionPool[]>(saved.pools)
  const poolsRef = useRef(pools)
  poolsRef.current = pools
  const [selectedId, setSelectedId] = useState(saved.pools[0]?.id ?? UNASSIGNED_POOL)
  const [currentParentId, setCurrentParentId] = useState<string | undefined>(undefined)
  const [query, setQuery] = useState('')
  const [poolPage, setPoolPage] = useState(1)
  const [previewCustomer, setPreviewCustomer] = useState<string>()
  const [previewPage, setPreviewPage] = useState(1)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [storageError, setStorageError] = useState(saved.error)
  const [poolSaving, setPoolSaving] = useState(false)
  const poolSaveLock = useRef(false)
  const poolSaveGeneration = useRef(0)
  const configReady = !storageError && !poolSaving && !loading && !loadError
  const [refresh, setRefresh] = useState(0)
  const [editor, setEditor] = useState<PoolEditor>()
  const [editorError, setEditorError] = useState('')
  const [deleting, setDeleting] = useState<ImpositionPool>()
  const [settingsId, setSettingsId] = useState<string>()
  const [reclassifyConfirmOpen, setReclassifyConfirmOpen] = useState(false)
  const [tab, setTab] = useState('images')
  const [customer, setCustomer] = useState<string>()
  const [imagePage, setImagePage] = useState(1)
  const [manageId, setManageId] = useState<string>()
  const [manageKeys, setManageKeys] = useState<string[]>([])
  const [manageQuery, setManageQuery] = useState('')
  const [manageFilter, setManageFilter] = useState('all')
  const [destination, setDestination] = useState<string>()
  const [checkedKeys, setCheckedKeys] = useState<string[]>([])

  async function persistPools(next: ImpositionPool[], modeHint?: { shared?: boolean } | null): Promise<boolean> {
    if (poolSaveLock.current) return false
    poolSaveLock.current = true; setPoolSaving(true)
    poolSaveGeneration.current++
    try {
      const mode = modeHint ?? await storageMode()
      if (mode?.shared) await invoke('save_cloud_pools', { pools: next })
      else localStorage.setItem(saved.storageKey, JSON.stringify(next))
      setPools(next); setStorageError(''); return true
    } catch (reason) { setStorageError(`保存拼版池失败：${String(reason)}。本次修改未保存，请刷新后重试。`); return false }
    finally { poolSaveGeneration.current++; poolSaveLock.current = false; setPoolSaving(false) }
  }

  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    const generation = poolSaveGeneration.current
    setLoading(true); setLoadError('')
    void Promise.all([
      loadPoolRecords(controller.signal),
      storageMode().then(async mode => ({
        mode,
        sharedPools: mode?.shared ? (await invoke<{ pools: unknown }>('load_cloud_pools')).pools : null,
      })),
    ]).then(async ([next, { mode, sharedPools }]) => {
      if (controller.signal.aborted) return
      setRecords(next)
      let activePools = poolsRef.current
      if (sharedPools !== null && generation === poolSaveGeneration.current && !poolSaveLock.current) {
        try {
          activePools = sanitizePools(sharedPools)
          setPools(activePools)
          setStorageError('')
        } catch (reason) {
          setStorageError(`读取云端拼版池配置失败：${String(reason)}`)
          return
        }
      }
      if (!saved.error && generation === poolSaveGeneration.current && !poolSaveLock.current && hasEnabledPoolRules(activePools)) {
        const ruleProducts = hasPoolCategoryRules(activePools) ? await loadPublicProductConfigs().catch(() => null) : []
        if (!ruleProducts || controller.signal.aborted || generation !== poolSaveGeneration.current || poolSaveLock.current) return
        const result = autoClassifyPools(activePools, poolImages(next, ruleProducts), { mode: 'unassigned' })
        if (result.changed && result.assignedCount > 0 && !controller.signal.aborted) {
          const ok = await persistPools(result.pools, mode)
          if (ok && !controller.signal.aborted) {
            messageApi.success(`已自动归类 ${result.assignedCount} 张待拼版图片到对应池子`)
          }
        }
      }
    })
      .catch(reason => { if (!controller.signal.aborted) setLoadError(`加载图片失败：${String(reason)}`) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [active, revision, refresh])

  const allImages = useMemo(() => poolImages(records, products), [records, products])
  const byPool = useMemo(() => {
    const byKey = new Map(allImages.map(item => [item.key, item]))
    return new Map(pools.map(pool => [pool.id, pool.imageKeys.flatMap(key => { const item = byKey.get(key); return item ? [item] : [] })]))
  }, [allImages, pools])
  const owners = useMemo(() => new Map(pools.flatMap(pool => pool.imageKeys.map(key => [key, pool] as const))), [pools])
  const unassigned = useMemo(() => allImages.filter(item => !owners.has(item.key)), [allImages, owners])
  const catalog = useMemo(() => collectRuleFieldCatalog(allImages, products), [allImages, products])
  const hasEnabledRules = useMemo(() => hasEnabledPoolRules(pools), [pools])
  const selectedPool = pools.find(pool => pool.id === selectedId)
  const inDetail = showDetail && (selectedId === UNASSIGNED_POOL || !!selectedPool)
  const selectedPoolPath = useMemo(() => selectedPool ? getPoolPath(pools, selectedPool.id) : [], [pools, selectedPool])
  const selectedDescendantIds = useMemo(() => selectedPool ? getPoolDescendantIds(pools, selectedPool.id) : [], [pools, selectedPool])
  const selectedImages = selectedPool ? byPool.get(selectedId) ?? EMPTY_POOL_IMAGES : unassigned
  const selectedSubtreeImages = useMemo(() => {
    if (!selectedPool) return EMPTY_POOL_IMAGES
    if (!selectedDescendantIds.length) return selectedImages
    return [selectedPool.id, ...selectedDescendantIds].flatMap(id => byPool.get(id) ?? EMPTY_POOL_IMAGES)
  }, [selectedPool, selectedDescendantIds, selectedImages, byPool])
  const customers = useMemo(() => poolCustomers(selectedImages), [selectedImages])
  const visibleImages = selectedImages.filter(item => !customer || item.customer === customer)
  const currentImagePage = Math.min(imagePage, Math.max(1, Math.ceil(visibleImages.length / 6)))
  const selectedName = selectedPool?.name ?? '待分类图片'
  const ready = configReady && !loading && !loadError
  const search = query.trim().toLocaleLowerCase()
  const breadcrumbPath = useMemo(() => getPoolPath(pools, currentParentId), [pools, currentParentId])
  const currentLevelPools = useMemo(() => getChildPools(pools, currentParentId), [pools, currentParentId])
  const basePools = search ? pools : currentLevelPools
  const visiblePools = basePools.filter(pool => `${getPoolPath(pools, pool.id).map(item => item.name).join(' / ')} ${summarizePoolRule(pool.rule, catalog)} ${(byPool.get(pool.id) ?? []).map(item => item.customer).join(' ')}`.toLocaleLowerCase().includes(search))
  const currentPoolPage = Math.min(poolPage, Math.max(1, Math.ceil(visiblePools.length / poolPageSize)))
  const previewImages = selectedImages.filter(item => item.customer === previewCustomer)
  const currentPreviewPage = Math.min(previewPage, Math.max(1, Math.ceil(previewImages.length / 6)))
  const manageable = allImages.filter(item => (manageFilter !== 'unassigned' || !owners.has(item.key) || owners.get(item.key)?.id === manageId)
    && `${item.customer} ${item.image.name} ${item.image.productName}`.toLowerCase().includes(manageQuery.trim().toLowerCase()))

  const settingsPool = settingsId ? pools.find(pool => pool.id === settingsId) : undefined
  const settingsSiblings = settingsPool ? getChildPools(pools, settingsPool.parentId) : []
  const settingsPoolIndex = settingsPool ? settingsSiblings.findIndex(pool => pool.id === settingsPool.id) : -1
  const editorParentOptions = useMemo(() => {
    const blocked = new Set<string>(editor?.id ? [editor.id, ...getPoolDescendantIds(pools, editor.id)] : [])
    return pools
      .filter(pool => !blocked.has(pool.id))
      .map(pool => ({
        value: pool.id,
        label: getPoolPath(pools, pool.id).map(item => item.name).join(' / '),
      }))
  }, [pools, editor?.id])
  const deletingChildCount = deleting ? getChildPools(pools, deleting.id).length : 0

  const commit = (next: ImpositionPool[]) => persistPools(next)
  function openDetail(id: string) {
    select(id)
    setShowDetail(true)
    setTab('images')
  }
  function select(id: string) { setSelectedId(id); setCustomer(undefined); setImagePage(1); setCheckedKeys([]); setPreviewCustomer(undefined); setPreviewPage(1) }
  function openManager(pool: ImpositionPool) { setManageId(pool.id); setManageKeys((byPool.get(pool.id) ?? []).map(item => item.key)); setManageQuery(''); setManageFilter('all') }
  async function saveEditor() {
    if (!editor) return
    const name = editor.name.trim()
    const parentId = editor.parentId || undefined
    if (!name) { setEditorError('请填写池子名称'); return }
    if (pools.some(pool => pool.id !== editor.id && (pool.parentId ?? undefined) === parentId && pool.name === name)) {
      setEditorError('同级下已有同名池子，请换一个名称')
      return
    }
    const id = editor.id ?? crypto.randomUUID()
    const next = editor.id
      ? pools.map(pool => {
          if (pool.id !== id) return pool
          const updated: ImpositionPool = { ...pool, name, color: editor.color }
          if (parentId) updated.parentId = parentId
          else delete updated.parentId
          return updated
        })
      : [...pools, { id, name, color: editor.color, ...(parentId ? { parentId } : {}), imageKeys: [] }]
    if (await commit(next)) {
      setEditor(undefined)
      if (!editor.id) {
        setQuery('')
        setCurrentParentId(parentId)
        const levelPools = getChildPools(next, parentId)
        setPoolPage(Math.max(1, Math.ceil(levelPools.length / poolPageSize)))
        select(id)
        setSettingsId(id)
      }
    }
  }
  async function saveRule(poolId: string, rule: PoolClassificationRule | undefined) {
    const withRule = pools.map(pool => pool.id === poolId ? { ...pool, ...(rule ? { rule } : { rule: undefined }) } : pool)
    const classified = hasEnabledPoolRules(withRule)
      ? autoClassifyPools(withRule, allImages, { mode: 'unassigned' })
      : { pools: withRule, changed: false, assignedCount: 0, unassignedCount: 0, assignmentsByPool: {} }
    if (await commit(classified.pools)) {
      setSettingsId(undefined)
      if (!rule) {
        messageApi.info('已清空该池子的自动分类规则')
      } else if (classified.assignedCount > 0) {
        messageApi.success(`规则已保存，并自动归入 ${classified.assignedCount} 张待分类图片`)
      } else {
        messageApi.success('自动分类规则已保存')
      }
    }
  }
  async function reorderPriority(poolId: string, direction: 'up' | 'down') {
    const next = movePoolPriority(pools, poolId, direction)
    if (next === pools) return
    if (await commit(next)) {
      const target = next.find(pool => pool.id === poolId)
      const levelPools = search ? next : getChildPools(next, target?.parentId)
      const nextIndex = levelPools.findIndex(pool => pool.id === poolId)
      if (nextIndex >= 0) setPoolPage(Math.floor(nextIndex / poolPageSize) + 1)
      messageApi.success('已更新同级池子匹配优先级')
    }
  }
  async function runAutoClassify(mode: 'unassigned' | 'all') {
    if (!ready) return
    const result = autoClassifyPools(pools, allImages, { mode })
    if (!result.changed) {
      messageApi.info(mode === 'all' ? '所有图片均已符合当前分类规则' : '当前没有符合规则的待分类图片')
      return
    }
    if (await commit(result.pools)) {
      if (mode === 'all') {
        messageApi.success(`已按规则重新分类：归入池子 ${result.assignedCount} 张，未命中规则 ${result.unassignedCount} 张`)
      } else {
        messageApi.success(`已自动归类 ${result.assignedCount} 张待分类图片`)
      }
    }
  }
  function startPool() { if (selectedImages.length && ready) onStart(recordsForPool(records, selectedImages)) }
  function startSubtreePool() { if (selectedSubtreeImages.length && ready) onStart(recordsForPool(records, selectedSubtreeImages)) }
  function enterPoolChildren(pool: ImpositionPool) {
    setQuery('')
    setCurrentParentId(pool.id)
    setPoolPage(1)
    setShowDetail(false)
  }

  return <section className="imposition-pools" aria-label="拼版池">
    {messageContext}
    <div className="pool-page-card">
    <header className="pool-page-header">
      <h1>拼版池</h1>
      <div className="pool-page-actions">
        <Button icon={<ArrowLeft size={16}/>} onClick={inDetail ? () => setShowDetail(false) : onBack}>{inDetail ? '返回拼版池' : '返回列表'}</Button>
        <Tooltip title={hasEnabledRules ? '按各池子优先级规则，自动将当前「待分类」图片归入对应池子（保留手工调整）' : '请先在池子卡片点击「设置分类」启用规则'}>
          <Button icon={<Sparkles size={15}/>} disabled={!ready || !hasEnabledRules} onClick={() => void runAutoClassify('unassigned')}>一键自动分类</Button>
        </Tooltip>
        <Tooltip title={hasEnabledRules ? '按当前各池子优先级与规则全量重算全部待拼版图片（将覆盖手工调整）' : '请先启用至少一条分类规则'}>
          <Button icon={<RotateCcw size={15}/>} disabled={!ready || !hasEnabledRules || !allImages.length} onClick={() => setReclassifyConfirmOpen(true)}>按规则重新分类</Button>
        </Tooltip>
        <Button icon={<RefreshCw size={15}/>} loading={loading} onClick={() => setRefresh(value => value + 1)}>刷新</Button>
        {!inDetail && <Button type="primary" icon={<Plus size={16}/>} disabled={!configReady} onClick={() => {
          setEditorError('')
          setEditor({ name: '', color: POOL_COLORS[pools.length % POOL_COLORS.length], parentId: currentParentId })
        }}>{currentParentId ? '新建子池' : '新建池子'}</Button>}
      </div>
    </header>
    <div className="pool-totals">
      <span>池内设计 <strong>{loading ? '—' : allImages.length - unassigned.length}</strong> 张</span>
      <span>拼版中 <strong>{pagination.runningCount}</strong> 个任务</span>
      <span>排队中 <strong>{pagination.queuedCount}</strong> 个任务</span>
      <div className="pool-settings">
        <Tooltip title="开启后，本机只处理已归池的图片。已付款和未付款均可入队，同一订单跨池时分别计算。">
          <label className="imposition-auto-toggle">
            <span>本机自动拼版</span>
            <Switch
              size="small"
              aria-label="本机自动拼版"
              checked={autoEnabled}
              onChange={checked => setAutoImpositionEnabled(checked)}
            />
          </label>
        </Tooltip>
        <div className="imposition-threshold-control">
          <span>追加拆板阈值</span>
          <Tooltip
            title="追加订单时，利用率低于阈值的独立单板会拆出图片，与新订单一起重拼。达到阈值的单板和重复主版会保留。异形立牌建议设置为 60%。"
          >
            <span className="imposition-help-icon" role="img" aria-label="追加拆板阈值说明" tabIndex={0}>
              <HelpCircle size={14} />
            </span>
          </Tooltip>
          <InputNumber
            size="small"
            aria-label="追加拆板阈值"
            min={MIN_APPEND_THRESHOLD_PERCENT}
            max={MAX_APPEND_THRESHOLD_PERCENT}
            step={5}
            precision={0}
            value={appendThresholdPercent}
            suffix="%"
            style={{ width: 84 }}
            onChange={value => {
              if (typeof value === 'number') setAppendUtilizationThresholdPercent(value)
            }}
          />
        </div>
      </div>
      <Button className="pool-inbox" icon={<Inbox size={16}/>} onClick={() => openDetail(UNASSIGNED_POOL)}>待分类 {unassigned.length} 张 <ChevronRight size={14}/></Button>
    </div>
    {(loadError || storageError) && <Alert type="error" showIcon message={loadError || storageError} action={loadError ? <Button size="small" onClick={() => setRefresh(value => value + 1)}>重试</Button> : undefined}/>}
    <Spin wrapperClassName="pool-loading-shell" spinning={loading || poolSaving} tip="正在读取待拼版图片…"><div className="pool-workbench">
      {!inDetail ? <section className="pool-shelf">
        <div className="pool-filters">
          <Tabs activeKey={search ? 'search' : breadcrumbPath[0]?.id ?? 'all'} onChange={key => {
            setQuery('')
            setCurrentParentId(key === 'all' ? undefined : key)
            setPoolPage(1)
          }} items={[
            { key: 'all', label: '全部拼版池' },
            ...getChildPools(pools).filter(pool => pools.some(child => child.parentId === pool.id)).map(pool => ({ key: pool.id, label: pool.name })),
            ...(search ? [{ key: 'search', label: '搜索结果' }] : []),
          ]}/>
          <Input prefix={<Search size={15}/>} placeholder="搜索池子、规则或客户" aria-label="搜索池子或客户" value={query} allowClear onChange={event => { setQuery(event.target.value); setPoolPage(1) }}/></div>
        {currentParentId && !search && <div className="pool-hierarchy-bar">
          <div className="pool-hierarchy-crumbs">
            <button type="button" onClick={() => { setCurrentParentId(undefined); setPoolPage(1) }}>全部拼版池</button>
            {breadcrumbPath.map((item, idx) => <span key={item.id} className="pool-hierarchy-crumb-item"><ChevronRight size={14}/>{idx < breadcrumbPath.length - 1 ? <button type="button" onClick={() => { setCurrentParentId(item.id); setPoolPage(1) }}>{item.name}</button> : <strong>{item.name}</strong>}</span>)}
          </div>
          <Button size="small" icon={<ArrowLeft size={13}/>} onClick={() => { const parent = breadcrumbPath[breadcrumbPath.length - 2]?.id; setCurrentParentId(parent); setPoolPage(1) }}>返回上级</Button>
        </div>}
        <div className="pool-shelf-grid">{visiblePools.slice((currentPoolPage - 1) * poolPageSize, currentPoolPage * poolPageSize).map(pool => {
          const images = byPool.get(pool.id) ?? []
          const directChildren = getChildPools(pools, pool.id)
          const descendantIds = getPoolDescendantIds(pools, pool.id)
          const subtreeImages = descendantIds.length ? [pool.id, ...descendantIds].flatMap(id => byPool.get(id) ?? []) : images
          const orders = new Set(images.map(item => item.jobId)).size
          const siblings = getChildPools(pools, pool.parentId)
          const priorityIndex = siblings.findIndex(item => item.id === pool.id)
          const ruleSummary = summarizePoolRule(pool.rule, catalog)
          const ruleActive = hasActivePoolRule(pool.rule)
          const pathLabel = search && pool.parentId ? getPoolPath(pools, pool.id).slice(0, -1).map(item => item.name).join(' / ') : ''
          const running = runningPools.has(pool.id)
          const status = running ? '拼版中' : queuedPools.has(pool.id) ? '排队中'
            : !images.length ? '空池' : partialTasks ? '有图稿' : '等待中'
          return <article key={pool.id} className={`pool-bin pool-tone-${pool.color} ${running ? 'is-running' : ''}`}>
            <button type="button" className="pool-bin-open" aria-label={`查看${pool.name}`} onClick={() => openDetail(pool.id)}>
              <span className="pool-bin-title">
                <strong title={pool.name}>{pool.name}</strong>
                <span className="pool-priority-badge" title="同级分类优先级">#{priorityIndex + 1}</span>
                <span className="pool-state" data-empty={status === '空池'}>{status}</span>
              </span>
              <small title={ruleSummary}>{pathLabel && pathLabel + ' / '}{ruleActive ? ruleSummary : '未启用自动分类'}</small>
              <PoolBasin images={images} number={pools.indexOf(pool) + 1}/>
              <span className="pool-bin-count"><strong>{images.length}</strong> 张　{orders} 个订单 <span>进入池子 →</span></span>
            </button>
            <Dropdown trigger={['click']} menu={{ items: [
              { key: 'create-child', label: '创建子池', icon: <FolderPlus size={14}/> },
              ...(directChildren.length ? [{ key: 'enter-children', label: `查看子池（${directChildren.length}）`, icon: <ChevronRight size={14}/> }] : []),
              { type: 'divider' },
              { key: 'up', label: '上移优先级', icon: <ArrowUp size={14}/>, disabled: priorityIndex <= 0 },
              { key: 'down', label: '下移优先级', icon: <ArrowDown size={14}/>, disabled: priorityIndex >= siblings.length - 1 },
              { type: 'divider' },
              { key: 'rename', label: '重命名 / 调整上级', icon: <Pencil size={14}/> },
              { key: 'delete', label: '删除池子', danger: true, icon: <Trash2 size={14}/> },
            ], onClick: ({ key }) => {
              if (key === 'create-child') { setEditorError(''); setEditor({ name: '', color: POOL_COLORS[pools.length % POOL_COLORS.length], parentId: pool.id }) }
              else if (key === 'enter-children') enterPoolChildren(pool)
              else if (key === 'delete') setDeleting(pool)
              else if (key === 'up' || key === 'down') void reorderPriority(pool.id, key)
              else { setEditorError(''); setEditor(pool) }
            } }}><Button className="pool-card-menu" type="text" size="small" aria-label={`${pool.name}更多操作`} icon={<MoreHorizontal size={19}/>} disabled={!configReady}/></Dropdown>
            <footer>
              {directChildren.length > 0 && <Button type="link" size="small" onClick={() => enterPoolChildren(pool)}>子池({directChildren.length}) · 含本池 {subtreeImages.length} 张</Button>}
              <Button type="link" size="small" icon={<Settings2 size={14}/>} onClick={() => setSettingsId(pool.id)}>设置分类</Button>
            </footer>
          </article>
        })}</div>
        {!visiblePools.length && !loading && <Empty description={search ? '没有匹配的池子或客户' : '点击新建池子，配置分类规则'}/>}
        <footer className="pool-overview-pagination"><span>{search && !visiblePools.length ? '没有匹配的池子或客户' : `共 ${visiblePools.length} 个池子`}</span>{visiblePools.length > poolPageSize && <Pagination size="small" current={currentPoolPage} pageSize={poolPageSize} total={visiblePools.length} showSizeChanger={false} onChange={setPoolPage}/>}</footer>
      </section> : <section className={`pool-detail pool-tone-${selectedPool?.color ?? 'blue'}`} aria-label={`${selectedName}明细`}>
        <header className="pool-detail-heading"><span className="pool-symbol"><Layers size={27}/></span><div>{selectedPoolPath.length > 1 && <div className="pool-detail-path">{selectedPoolPath.slice(0, -1).map(item => item.name).join(' / ')}</div>}<h2>{selectedName}</h2><p>{selectedDescendantIds.length > 0 ? `本池 ${selectedImages.length} 张设计 · 含 ${selectedDescendantIds.length} 个子池共 ${selectedSubtreeImages.length} 张` : `${selectedImages.length} 张设计 · ${customers.length} 位客户`}</p></div>{selectedPool && <div className="pool-detail-heading-actions"><Button type="link" icon={<FolderPlus size={15}/>} disabled={!configReady} onClick={() => { setEditorError(''); setEditor({ name: '', color: POOL_COLORS[pools.length % POOL_COLORS.length], parentId: selectedPool.id }) }}>创建子池</Button><Button type="link" icon={<Settings2 size={15}/>} onClick={() => setSettingsId(selectedPool.id)}>设置分类</Button></div>}</header>
        <Tabs className="pool-detail-tabs" activeKey={tab} onChange={value => { setTab(value); setImagePage(1) }} items={[{ key: 'customers', label: '客户分布' }, { key: 'images', label: '设计明细' }]}/>
        {!selectedImages.length ? <div className="pool-detail-empty"><Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={selectedPool ? '池子里还没有图片' : '暂无待分类图片'}/>{selectedPool && <Button type="primary" disabled={!ready} icon={<Plus size={15}/>} onClick={() => openManager(selectedPool)}>添加图片</Button>}<p>实际图片入池后，将显示真实缩略图和客户分布。</p></div> : <>
          {tab === 'customers' ? <PoolCustomerPie key={selectedId} customers={customers} onSelect={name => { setPreviewCustomer(name); setPreviewPage(1) }}/> : <>
          <div className="pool-section-heading pool-images-heading"><h3>全部设计</h3><Select aria-label="按客户筛选图片" value={customer} placeholder="全部客户" allowClear onChange={value => { setCustomer(value); setImagePage(1); setCheckedKeys([]) }} options={customers.map(client => ({ value: client.name, label: client.name }))}/></div>
          <div className="pool-image-grid">{visibleImages.slice((currentImagePage - 1) * 6, currentImagePage * 6).map(item => <div className="pool-image-tile" key={item.key}><div className="pool-image-preview"><ImpositionThumbnail path={item.image.filePath} name={item.image.name}/>{!selectedPool && <Checkbox aria-label={`选择 ${item.customer} ${item.image.name}`} checked={checkedKeys.includes(item.key)} onChange={event => setCheckedKeys(current => event.target.checked ? [...current, item.key] : current.filter(key => key !== item.key))}/>}</div><strong title={item.image.name}>{item.image.name}</strong><span title={item.customer}>{item.customer}</span><small>{item.image.productName || '未设置产品'} · {item.image.widthMm} × {item.image.heightMm} mm</small></div>)}</div>
          <Pagination size="small" current={currentImagePage} pageSize={6} total={visibleImages.length} showSizeChanger={false} onChange={setImagePage}/></>}
        </>}
        <footer className="pool-detail-actions">{selectedPool ? <><Button type="primary" disabled={!ready || !selectedImages.length} onClick={startPool}>开始拼版</Button>{selectedDescendantIds.length > 0 && <Button type="primary" ghost disabled={!ready || !selectedSubtreeImages.length} onClick={startSubtreePool}>合并子池拼版（{selectedSubtreeImages.length}）</Button>}<Button disabled={!ready} icon={<Plus size={15}/>} onClick={() => openManager(selectedPool)}>管理图片</Button></> : <><Select aria-label="选择目标池子" placeholder="选择目标池子" value={destination} onChange={setDestination} options={pools.map(pool => ({ value: pool.id, label: getPoolPath(pools, pool.id).map(item => item.name).join(' / ') }))}/><Button type="primary" disabled={!ready || !checkedKeys.length || !pools.some(pool => pool.id === destination)} onClick={async () => { const target = pools.find(pool => pool.id === destination); if (target && await commit(replacePoolImages(pools, target.id, [...target.imageKeys, ...checkedKeys], { trackManualExclusions: true }))) { setCheckedKeys([]); select(target.id) } }}>移入池子{checkedKeys.length ? `（${checkedKeys.length}）` : ''}</Button></>}</footer>
      </section>}
    </div></Spin>
    </div>
    <Modal title={`${previewCustomer ?? ''} · 图片缩略图（${previewImages.length} 张）`} open={Boolean(previewCustomer)} onCancel={() => setPreviewCustomer(undefined)} footer={null} width="min(1000px, calc(100vw - 48px))" centered destroyOnHidden className="pool-customer-preview-modal">
      <p className="pool-customer-preview-caption">{selectedName} · {previewImages.length} 张图片</p>
      <div className="pool-customer-preview-grid">{previewImages.slice((currentPreviewPage - 1) * 6, currentPreviewPage * 6).map(item => <div className="pool-image-tile" key={item.key}><div className="pool-image-preview"><ImpositionThumbnail path={item.image.filePath} name={item.image.name}/></div><strong title={item.image.name}>{item.image.name}</strong><span>{item.image.productName || '未设置产品'}</span></div>)}</div>
      <Pagination size="small" current={currentPreviewPage} pageSize={6} total={previewImages.length} showSizeChanger={false} onChange={setPreviewPage}/>
    </Modal>
    <Modal title={editor?.id ? '编辑池子' : editor?.parentId ? '新建子池' : '新建池子'} open={Boolean(editor)} onCancel={() => setEditor(undefined)} onOk={saveEditor} okText="保存" cancelText="取消" destroyOnHidden><div className="pool-editor">{editorError && <Alert type="error" message={editorError}/>}<label htmlFor="pool-name">池子名称</label><Input id="pool-name" maxLength={30} placeholder="例如：生产池 A" value={editor?.name ?? ''} onChange={event => setEditor(current => current && ({ ...current, name: event.target.value }))} onPressEnter={saveEditor}/><label htmlFor="pool-parent">所属上级池子（可选）</label><Select id="pool-parent" allowClear placeholder="无（顶级拼版池）" value={editor?.parentId} options={editorParentOptions} onChange={value => setEditor(current => current && ({ ...current, parentId: value }))}/><span>池子颜色</span><Radio.Group className="pool-color-options" value={editor?.color} onChange={event => setEditor(current => current && ({ ...current, color: event.target.value }))} options={POOL_COLOR_OPTIONS.map(option => ({ value: option.value, label: <span className={`pool-color-option pool-tone-${option.value}`}><span className="pool-color-dot"/>{option.label}</span> }))}/></div></Modal>
    <Modal title={`删除“${deleting?.name ?? ''}”？`} open={Boolean(deleting)} onCancel={() => setDeleting(undefined)} okText="删除池子" cancelText="取消" okButtonProps={{ danger: true }} onOk={async () => { if (deleting && await commit(removePoolPromotingChildren(pools, deleting.id))) { if (selectedId === deleting.id) select(UNASSIGNED_POOL); if (currentParentId === deleting.id) setCurrentParentId(deleting.parentId); setDeleting(undefined) } }}><p>{deletingChildCount > 0 ? `删除后，其下 ${deletingChildCount} 个子池将自动上移一级；` : ''}池内图片会回到待分类区域，原始图片和产品数据会保留。</p></Modal>
    <Modal
      title="按规则重新分类全部待拼版图片？"
      open={reclassifyConfirmOpen}
      onCancel={() => setReclassifyConfirmOpen(false)}
      okText="确认重新分类"
      cancelText="取消"
      okButtonProps={{ loading: poolSaving }}
      onOk={async () => {
        setReclassifyConfirmOpen(false)
        await runAutoClassify('all')
      }}
    >
      <p style={{ margin: 0 }}>将按当前各池子的优先级顺序与规则重新归集全部 {allImages.length} 张待拼版图片，会覆盖之前的手工归池或手工移出记录；未命中任何规则的图片将回到「待分类」。</p>
    </Modal>
    <PoolRuleDrawer
      pool={settingsPool}
      poolIndex={settingsPoolIndex}
      totalPools={settingsSiblings.length}
      allImages={allImages}
      unassignedImages={unassigned}
      catalog={catalog}
      catalogError={catalogError}
      catalogRefreshing={catalogRefreshing}
      onRefreshCatalog={async () => { await refreshCatalog(); setRefresh(value => value + 1) }}
      saving={poolSaving}
      onClose={() => setSettingsId(undefined)}
      onMovePriority={direction => { if (settingsPool) void reorderPriority(settingsPool.id, direction) }}
      onSave={rule => settingsPool ? saveRule(settingsPool.id, rule) : Promise.resolve()}
    />
    <Modal title={`${pools.find(pool => pool.id === manageId)?.name ?? ''} · 管理图片`} open={Boolean(manageId)} width={920} onCancel={() => setManageId(undefined)} okText={`保存所选图片（${manageKeys.length}）`} cancelText="取消" okButtonProps={{ disabled: !ready }} onOk={async () => { if (manageId && await commit(replacePoolImages(pools, manageId, manageKeys, { trackManualExclusions: true }))) setManageId(undefined) }} destroyOnHidden>
      <Alert type="info" showIcon message="勾选图片加入当前池，取消勾选移回待分类并保留手工调整（自动分类不会重复拉回）。选择其他池的图片会将它移入当前池。"/>
      <div className="pool-manage-toolbar"><Input aria-label="搜索待归集图片" prefix={<Search size={15}/>} placeholder="搜索客户、图片或产品" value={manageQuery} onChange={event => setManageQuery(event.target.value)}/><Radio.Group value={manageFilter} onChange={event => setManageFilter(event.target.value)} options={[{ label: '全部图片', value: 'all' }, { label: '待分类及本池', value: 'unassigned' }]}/></div>
      <Table<PoolImage> rowKey="key" size="small" dataSource={manageable} scroll={{ x: 650, y: 380 }} pagination={{ pageSize: 10, showSizeChanger: false }} rowSelection={{ selectedRowKeys: manageKeys, preserveSelectedRowKeys: true, onChange: keys => setManageKeys(keys.map(String)) }} columns={[{ title: '图片', key: 'image', width: 72, render: (_, item) => <ImpositionThumbnail path={item.image.filePath} name={item.image.name}/> }, { title: '文件名', key: 'name', render: (_, item) => item.image.name }, { title: '客户', dataIndex: 'customer' }, { title: '产品', key: 'product', render: (_, item) => item.image.productName || '未设置产品' }, { title: '当前池子', key: 'pool', render: (_, item) => owners.get(item.key)?.name ?? <Tag color="orange">待分类</Tag> }]}/>
    </Modal>
  </section>
}

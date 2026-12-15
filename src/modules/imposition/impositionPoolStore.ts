import { impositionImageId, listPendingImpositions, loadImpositionJob, type ImpositionRecord, type ProductionImage } from './impositionRecords'
import type { PaymentStatus } from '../schematic-review/reviewRecords'
import { invoke, storageMode } from '../../services/backend'
import { autoClassifyPools, hasEnabledPoolRules, hasPoolCategoryRules, normalizePoolRule, type PoolClassificationRule } from './impositionPoolRules'
import { loadPublicProductConfigs } from '../schematic/services/publicProductOptionService'
import type { ProductConfig } from '../schematic/services/productConfigService'
import { listPersistedImpositionTasks } from './impositionTaskApi'

export const POOL_COLOR_OPTIONS = [
  { value: 'blue', label: '浅蓝' }, { value: 'teal', label: '青绿' }, { value: 'violet', label: '淡紫' },
  { value: 'rose', label: '玫粉' }, { value: 'orange', label: '珊瑚橙' }, { value: 'amber', label: '琥珀' },
  { value: 'green', label: '草绿' }, { value: 'cyan', label: '天青' }, { value: 'slate', label: '雾灰' },
] as const
export type ImpositionPool = {
  id: string
  name: string
  color: typeof POOL_COLOR_OPTIONS[number]['value']
  parentId?: string
  imageKeys: string[]
  rule?: PoolClassificationRule
  manualExcludedKeys?: string[]
}
export type PoolImage = {
  key: string
  jobId: string
  customer: string
  paymentStatus: PaymentStatus
  productCategoryId?: string
  image: ProductionImage
}
export const POOL_COLORS = POOL_COLOR_OPTIONS.map(option => option.value)
export const UNASSIGNED_POOL = '__unassigned'
export const poolStorageKey = () => `printflow-imposition-pools-v1:${localStorage.getItem('printflow-account-name')?.trim() || 'local'}`

export function sanitizePools(value: unknown): ImpositionPool[] {
  if (!Array.isArray(value)) throw new Error('拼版池配置格式错误')
  const ids = new Set<string>()
  const assigned = new Set<string>()
  const parsed = value.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || !('id' in entry) || typeof entry.id !== 'string' || !entry.id || ids.has(entry.id)
      || !('name' in entry) || typeof entry.name !== 'string' || !entry.name.trim()
      || !('color' in entry) || !POOL_COLORS.includes(entry.color as ImpositionPool['color'])
      || !('imageKeys' in entry) || !Array.isArray(entry.imageKeys) || !entry.imageKeys.every(key => typeof key === 'string')) throw new Error('拼版池配置格式错误')
    ids.add(entry.id)
    const raw = entry as Record<string, unknown>
    let parentId: string | undefined
    if (raw.parentId !== undefined && raw.parentId !== null) {
      if (typeof raw.parentId !== 'string' || !raw.parentId.trim()) throw new Error('拼版池父级标识格式错误')
      parentId = raw.parentId
    }
    const imageKeys = entry.imageKeys.filter(key => { if (assigned.has(key)) return false; assigned.add(key); return true })
    const rule = normalizePoolRule(raw.rule)
    let manualExcludedKeys: string[] | undefined
    if (raw.manualExcludedKeys !== undefined && raw.manualExcludedKeys !== null) {
      if (!Array.isArray(raw.manualExcludedKeys) || !raw.manualExcludedKeys.every(key => typeof key === 'string')) {
        throw new Error('拼版池手工排除列表格式错误')
      }
      const keySet = new Set(imageKeys)
      const uniqueExcluded = [...new Set(raw.manualExcludedKeys.filter(key => !keySet.has(key)))]
      if (uniqueExcluded.length) manualExcludedKeys = uniqueExcluded
    }
    return {
      id: entry.id,
      name: entry.name,
      color: entry.color as ImpositionPool['color'],
      ...(parentId ? { parentId } : {}),
      imageKeys,
      ...(rule ? { rule } : {}),
      ...(manualExcludedKeys ? { manualExcludedKeys } : {}),
    }
  })

  const byId = new Map(parsed.map(pool => [pool.id, pool]))
  for (const pool of parsed) {
    if (!pool.parentId) continue
    if (pool.parentId === pool.id || !byId.has(pool.parentId)) {
      throw new Error('拼版池父级关系无效')
    }
    const visited = new Set<string>([pool.id])
    let cursor: string | undefined = pool.parentId
    while (cursor) {
      if (visited.has(cursor)) throw new Error('拼版池父级关系存在循环')
      visited.add(cursor)
      cursor = byId.get(cursor)?.parentId
    }
  }
  return parsed
}

export function getChildPools(pools: ImpositionPool[], parentId?: string): ImpositionPool[] {
  return pools.filter(pool => (pool.parentId ?? undefined) === (parentId ?? undefined))
}

export function getPoolPath(pools: ImpositionPool[], poolId?: string): ImpositionPool[] {
  if (!poolId) return []
  const byId = new Map(pools.map(pool => [pool.id, pool]))
  const path: ImpositionPool[] = []
  const visited = new Set<string>()
  let cursor: string | undefined = poolId
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor)
    const pool = byId.get(cursor)
    if (!pool) break
    path.unshift(pool)
    cursor = pool.parentId
  }
  return path
}

export function getPoolDescendantIds(pools: ImpositionPool[], poolId: string): string[] {
  const childrenByParent = new Map<string, ImpositionPool[]>()
  for (const pool of pools) {
    if (!pool.parentId) continue
    const list = childrenByParent.get(pool.parentId) ?? []
    list.push(pool)
    childrenByParent.set(pool.parentId, list)
  }
  const result: string[] = []
  const visited = new Set<string>([poolId])
  const visit = (id: string) => {
    for (const child of childrenByParent.get(id) ?? []) {
      if (visited.has(child.id)) continue
      visited.add(child.id)
      visit(child.id)
      result.push(child.id)
    }
  }
  visit(poolId)
  return result
}

/**
 * Orders pools in post-order (children/descendants before parent, preserving sibling order).
 * Used when creating imposition tasks so sub-pools are processed first and fall back to parent.
 */
export function orderPoolsChildrenFirst(pools: ImpositionPool[]): ImpositionPool[] {
  const byId = new Map(pools.map(pool => [pool.id, pool]))
  const childrenByParent = new Map<string | undefined, ImpositionPool[]>()
  for (const pool of pools) {
    const parentKey = pool.parentId && byId.has(pool.parentId) ? pool.parentId : undefined
    const list = childrenByParent.get(parentKey) ?? []
    list.push(pool)
    childrenByParent.set(parentKey, list)
  }
  const ordered: ImpositionPool[] = []
  const visited = new Set<string>()
  const visit = (pool: ImpositionPool) => {
    if (visited.has(pool.id)) return
    visited.add(pool.id)
    for (const child of childrenByParent.get(pool.id) ?? []) {
      visit(child)
    }
    ordered.push(pool)
  }
  for (const root of childrenByParent.get(undefined) ?? []) {
    visit(root)
  }
  for (const pool of pools) {
    if (!visited.has(pool.id)) visit(pool)
  }
  return ordered
}

export function removePoolPromotingChildren(pools: ImpositionPool[], poolId: string): ImpositionPool[] {
  const target = pools.find(pool => pool.id === poolId)
  if (!target) return pools
  return pools
    .filter(pool => pool.id !== poolId)
    .map(pool => {
      if (pool.parentId !== poolId) return pool
      if (target.parentId) return { ...pool, parentId: target.parentId }
      const { parentId: _removed, ...rest } = pool
      return rest
    })
}

export function readPools(): ImpositionPool[] {
  const raw = localStorage.getItem(poolStorageKey())
  if (!raw) return POOL_COLORS.slice(0, 3).map((color, index) => ({ id: `pool-${color}`, name: `生产池 ${String.fromCharCode(65 + index)}`, color, imageKeys: [] }))
  return sanitizePools(JSON.parse(raw))
}

export async function loadConfiguredPools(shared: boolean): Promise<ImpositionPool[]> {
  if (!shared) return readPools()
  const response = await invoke<{ pools: unknown }>('load_cloud_pools')
  return sanitizePools(response.pools)
}

// A pool owns references, never copies of production assets. Moving/deleting a
// pool cannot delete a source image or change its product attributes.
export function replacePoolImages(
  pools: ImpositionPool[],
  poolId: string,
  imageKeys: string[],
  options?: { trackManualExclusions?: boolean },
): ImpositionPool[] {
  const selected = new Set(imageKeys)
  const trackManual = Boolean(options?.trackManualExclusions)
  return pools.map(pool => {
    if (pool.id === poolId) {
      const removedFromTarget = trackManual
        ? pool.imageKeys.filter(key => !selected.has(key))
        : []
      const nextExcluded = [
        ...new Set([
          ...(pool.manualExcludedKeys ?? []).filter(key => !selected.has(key)),
          ...removedFromTarget,
        ]),
      ]
      return {
        ...pool,
        imageKeys: [...selected],
        ...(nextExcluded.length ? { manualExcludedKeys: nextExcluded } : { manualExcludedKeys: undefined }),
      }
    }
    const nextKeys = pool.imageKeys.filter(key => !selected.has(key))
    const nextExcluded = (pool.manualExcludedKeys ?? []).filter(key => !selected.has(key))
    return {
      ...pool,
      imageKeys: nextKeys,
      ...(nextExcluded.length ? { manualExcludedKeys: nextExcluded } : { manualExcludedKeys: undefined }),
    }
  })
}

export function poolImages(records: ImpositionRecord[], products: ProductConfig[] = []): PoolImage[] {
  const categories = new Map(products.map(product => [product.id, product.category?.id]))
  return records.flatMap(record =>
    record.images.map(image => ({
      key: impositionImageId(record.id, image.id),
      jobId: record.id,
      customer: record.customerName || '未填写客户',
      paymentStatus: record.paymentStatus ?? 'unpaid',
      productCategoryId: categories.get(image.productId),
      image,
    })),
  )
}

export function poolCustomers(images: PoolImage[]): Array<{ name: string; count: number }> {
  const counts = new Map<string, number>()
  for (const item of images) counts.set(item.customer, (counts.get(item.customer) ?? 0) + 1)
  return [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'))
}

/** Pool totals span all pending (`status === 'pending'`) jobs, independently of list search/page. */
export async function loadPoolRecords(signal: AbortSignal): Promise<ImpositionRecord[]> {
  const jobs = new Map<string, { id: string }>()
  let page = 1
  while (!signal.aborted) {
    const result = await listPendingImpositions({ page, pageSize: 100 })
    if (signal.aborted) return []
    for (const job of result.records) {
      if (job.status && job.status !== 'pending') continue
      jobs.set(job.id, job)
    }
    if (result.page * result.pageSize >= result.total) break
    if (result.page !== page || !result.records.length) throw new Error('待拼版记录已变化，请刷新后重试')
    page++
  }
  const pending = [...jobs.values()]
  if (!pending.length || signal.aborted) return []
  // Partially claimed orders remain pending until their last image is picked up.
  const tasks = await listPersistedImpositionTasks({ page: 1, pageSize: 1 })
  const claimed = new Set(tasks?.claimedJobIds)
  const records: ImpositionRecord[] = []
  let cursor = 0
  await Promise.all(Array.from({ length: Math.min(4, pending.length) }, async () => {
    while (!signal.aborted && cursor < pending.length) {
      const job = pending[cursor++]
      const partial = tasks?.partialClaims?.[job.id]
      if (!partial && claimed.has(job.id)) continue
      const record = await loadImpositionJob(job.id)
      if (signal.aborted || (record.status && record.status !== 'pending')) continue
      if (!partial) {
        records.push(record)
        continue
      }
      const taken = new Set(partial)
      const images = record.images.filter(image => !taken.has(image.id))
      if (images.length) records.push({ ...record, images, imageCount: images.length })
    }
  }))
  return records.sort((a, b) => b.submittedAt.localeCompare(a.submittedAt) || a.id.localeCompare(b.id))
}

export function recordsForPool(records: ImpositionRecord[], images: PoolImage[]): ImpositionRecord[] {
  const keys = new Set(images.map(item => item.key))
  return records.flatMap(record => {
    const selected = record.images.filter(image => keys.has(impositionImageId(record.id, image.id)))
    return selected.length ? [{ ...record, images: selected, imageCount: selected.length }] : []
  })
}

/**
 * Best-effort background auto-pooling right after a review is submitted to
 * production imposition. Immediately returns without extra RPCs when no pool
 * has an active classification rule enabled.
 */
export async function autoClassifySubmittedJob(jobId: string): Promise<number> {
  if (!jobId) return 0
  try {
    const mode = await storageMode()
    const pools = await loadConfiguredPools(Boolean(mode?.shared))
    if (!hasEnabledPoolRules(pools)) return 0
    const products = hasPoolCategoryRules(pools) ? await loadPublicProductConfigs() : []
    const record = await loadImpositionJob(jobId)
    if (!record || (record.status && record.status !== 'pending')) return 0
    const { pools: nextPools, changed, assignedCount } = autoClassifyPools(
      pools,
      poolImages([record], products),
      { mode: 'unassigned' },
    )
    if (!changed || assignedCount === 0) return 0
    if (mode?.shared) {
      await invoke('save_cloud_pools', { pools: nextPools })
    } else {
      localStorage.setItem(poolStorageKey(), JSON.stringify(nextPools))
    }
    return assignedCount
  } catch {
    // Non-blocking background enhancement: entering 拼版池 will also auto-classify.
    return 0
  }
}

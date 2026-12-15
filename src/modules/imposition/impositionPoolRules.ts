import type { ImpositionPool, PoolImage } from './impositionPoolStore'
import type { ProductConfig } from '../schematic/services/productConfigService'
import { isCatalogSizeOption } from '../schematic/services/productOptionRules'

export type PoolRuleFieldType = 'productCategory' | 'productId' | 'productName' | 'attribute' | 'paymentStatus' | 'customerName'
export type PoolRuleOperator = 'eq' | 'neq' | 'contains' | 'not_contains' | 'in' | 'not_in'

export type PoolRuleCondition = {
  id: string
  fieldType: PoolRuleFieldType
  attributeKey?: string
  operator: PoolRuleOperator
  value?: string
  values?: string[]
}

export type PoolClassificationRule = {
  enabled: boolean
  logic: 'all' | 'any'
  conditions: PoolRuleCondition[]
}

export const POOL_RULE_FIELD_OPTIONS: Array<{ value: PoolRuleFieldType; label: string }> = [
  { value: 'productCategory', label: '产品大类' },
  { value: 'productId', label: '具体产品' },
  { value: 'productName', label: '产品名称' },
  { value: 'attribute', label: '图片属性' },
  { value: 'paymentStatus', label: '付款状态' },
  { value: 'customerName', label: '客户名称' },
]

export const POOL_RULE_OPERATOR_OPTIONS: Array<{ value: PoolRuleOperator; label: string; shortLabel: string }> = [
  { value: 'eq', label: '等于', shortLabel: '=' },
  { value: 'neq', label: '不等于', shortLabel: '≠' },
  { value: 'contains', label: '包含', shortLabel: '含' },
  { value: 'not_contains', label: '不包含', shortLabel: '不含' },
  { value: 'in', label: '属于列表', shortLabel: '∈' },
  { value: 'not_in', label: '不属于列表', shortLabel: '∉' },
]

export const POOL_RULE_PAYMENT_OPTIONS = [
  { value: 'paid', label: '付款' },
  { value: 'unpaid', label: '未付款' },
] as const

const VALID_FIELD_TYPES = new Set<string>(POOL_RULE_FIELD_OPTIONS.map(option => option.value))
const VALID_OPERATORS = new Set<string>(POOL_RULE_OPERATOR_OPTIONS.map(option => option.value))

export function isListOperator(operator: PoolRuleOperator): boolean {
  return operator === 'in' || operator === 'not_in'
}

export function createEmptyPoolCondition(defaultAttributeKey?: string): PoolRuleCondition {
  return {
    id: crypto.randomUUID(),
    fieldType: defaultAttributeKey ? 'attribute' : 'productName',
    attributeKey: defaultAttributeKey,
    operator: 'eq',
    value: '',
    values: [],
  }
}

export function createDefaultPoolRule(defaultAttributeKey?: string): PoolClassificationRule {
  return {
    enabled: false,
    logic: 'all',
    conditions: defaultAttributeKey ? [createEmptyPoolCondition(defaultAttributeKey)] : [],
  }
}

export function normalizePoolRule(input: unknown): PoolClassificationRule | undefined {
  if (input === undefined || input === null) return undefined
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('拼版池分类规则格式错误')
  }
  const raw = input as Record<string, unknown>
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : false
  const logic = raw.logic === 'any' ? 'any' : raw.logic === 'all' ? 'all' : undefined
  if (!logic) throw new Error('拼版池分类规则逻辑无效')
  if (!Array.isArray(raw.conditions)) throw new Error('拼版池分类条件格式错误')
  const conditions: PoolRuleCondition[] = raw.conditions.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('拼版池分类条件格式错误')
    }
    const item = entry as Record<string, unknown>
    const fieldType = typeof item.fieldType === 'string' && VALID_FIELD_TYPES.has(item.fieldType)
      ? item.fieldType as PoolRuleFieldType
      : undefined
    const operator = typeof item.operator === 'string' && VALID_OPERATORS.has(item.operator)
      ? item.operator as PoolRuleOperator
      : undefined
    if (!fieldType || !operator) throw new Error('拼版池分类条件字段或操作符无效')
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `cond-${index + 1}`
    const attributeKey = typeof item.attributeKey === 'string' ? item.attributeKey.trim() : undefined
    const value = typeof item.value === 'string' ? item.value : undefined
    const values = Array.isArray(item.values)
      ? item.values.filter((v): v is string => typeof v === 'string').map(v => v.trim()).filter(Boolean)
      : undefined
    return {
      id,
      fieldType,
      ...(attributeKey ? { attributeKey } : {}),
      operator,
      ...(value !== undefined ? { value } : {}),
      ...(values !== undefined ? { values } : {}),
    }
  })
  return { enabled, logic, conditions }
}

function normalizeComparable(raw: string): string {
  return raw.trim().toLocaleLowerCase()
}

function splitMultiTokens(raw: string): string[] {
  const normalized = normalizeComparable(raw)
  if (!normalized) return []
  const parts = normalized
    .split(/\s*[/,，;；|]\s*/)
    .map(part => part.trim())
    .filter(Boolean)
  return parts.length > 1 ? [normalized, ...parts] : [normalized]
}

export function isConditionConfigured(condition: PoolRuleCondition): boolean {
  if (condition.fieldType === 'attribute' && !condition.attributeKey?.trim()) return false
  if (isListOperator(condition.operator)) {
    return Boolean(condition.values?.some(value => value.trim().length > 0))
  }
  return Boolean(condition.value?.trim().length)
}

export function hasActivePoolRule(rule?: PoolClassificationRule): boolean {
  return Boolean(rule?.enabled && rule.conditions.some(isConditionConfigured))
}

export function hasEnabledPoolRules(pools: ImpositionPool[]): boolean {
  return pools.some(pool => hasActivePoolRule(pool.rule))
}

export function hasPoolCategoryRules(pools: ImpositionPool[]): boolean {
  return pools.some(pool => pool.rule?.enabled && pool.rule.conditions.some(condition =>
    condition.fieldType === 'productCategory' && isConditionConfigured(condition),
  ))
}

function readCandidateValue(item: PoolImage, condition: PoolRuleCondition): string {
  switch (condition.fieldType) {
    case 'productCategory':
      return item.productCategoryId ?? ''
    case 'productId':
      return item.image.productId === 'a' ? '' : item.image.productId || ''
    case 'productName':
      return item.image.productName || ''
    case 'customerName':
      return item.customer || ''
    case 'paymentStatus':
      return item.paymentStatus || 'unpaid'
    case 'attribute': {
      const targetKey = condition.attributeKey?.trim()
      if (!targetKey) return ''
      const direct = item.image.attributes[targetKey]
      if (direct !== undefined) return direct
      const normalizedTarget = normalizeComparable(targetKey)
      const matchedEntry = Object.entries(item.image.attributes)
        .find(([key]) => normalizeComparable(key) === normalizedTarget)
      if (matchedEntry) return matchedEntry[1]
      const finishAlias = normalizedTarget === 'finish' ? '工艺' : normalizedTarget === '工艺' ? 'finish' : undefined
      return Object.entries(item.image.attributes).find(([key]) => normalizeComparable(key) === finishAlias)?.[1] ?? ''
    }
  }
}

export function matchesPoolCondition(item: PoolImage, condition: PoolRuleCondition): boolean {
  if (!isConditionConfigured(condition)) return false
  const actualRaw = readCandidateValue(item, condition)
  const isIdentity = condition.fieldType === 'productCategory' || condition.fieldType === 'productId'
  const normalize = isIdentity ? (value: string) => value.trim() : normalizeComparable
  const actual = normalize(actualRaw)
  if (!actual && isIdentity) return false

  if (isListOperator(condition.operator)) {
    const expectedList = (condition.values ?? [])
      .map(normalize)
      .filter(Boolean)
    if (!expectedList.length) return false
    const tokens = condition.fieldType === 'attribute' ? splitMultiTokens(actualRaw) : (actual ? [actual] : [])
    const matched = tokens.some(token => expectedList.includes(token))
    return condition.operator === 'in' ? matched : !matched
  }

  const expected = normalize(condition.value ?? '')
  if (!expected) return false
  switch (condition.operator) {
    case 'eq':
      return actual === expected
    case 'neq':
      return actual !== expected
    case 'contains':
      return actual.includes(expected)
    case 'not_contains':
      return !actual.includes(expected)
    default:
      return false
  }
}

export function matchesPoolRule(item: PoolImage, rule?: PoolClassificationRule): boolean {
  if (!rule?.enabled) return false
  const activeConditions = rule.conditions.filter(isConditionConfigured)
  if (!activeConditions.length) return false
  return rule.logic === 'any'
    ? activeConditions.some(condition => matchesPoolCondition(item, condition))
    : activeConditions.every(condition => matchesPoolCondition(item, condition))
}

function formatPaymentValue(value: string): string {
  if (value === 'paid') return '付款'
  if (value === 'unpaid') return '未付款'
  return value
}

export function formatPoolCondition(condition: PoolRuleCondition, catalog?: PoolFieldCatalog): string {
  const fieldLabel = condition.fieldType === 'attribute'
    ? (catalog?.attributeLabels.get(condition.attributeKey ?? '') || condition.attributeKey?.trim() || '属性')
    : condition.fieldType === 'productName' ? '产品' : POOL_RULE_FIELD_OPTIONS.find(option => option.value === condition.fieldType)?.label
  const display = (value: string) => {
    if (condition.fieldType === 'paymentStatus') return formatPaymentValue(value)
    if (condition.fieldType === 'productCategory') return catalog?.categories.get(value) ?? value
    if (condition.fieldType === 'productId') return catalog?.products.get(value) ?? value
    return catalog?.attributeValueLabels.get(condition.attributeKey ?? '')?.get(value) ?? value
  }
  const opMeta = POOL_RULE_OPERATOR_OPTIONS.find(option => option.value === condition.operator)
  const opLabel = opMeta?.shortLabel ?? condition.operator
  if (isListOperator(condition.operator)) {
    const vals = (condition.values ?? []).filter(Boolean).map(display)
    return `${fieldLabel} ${opLabel} [${vals.join('、')}]`
  }
  const val = display((condition.value ?? '').trim())
  return `${fieldLabel} ${opLabel} ${val}`
}

export function summarizePoolRule(rule?: PoolClassificationRule, catalog?: PoolFieldCatalog): string {
  if (!rule || !rule.conditions.some(isConditionConfigured)) return '待配置'
  const activeConditions = rule.conditions.filter(isConditionConfigured)
  const joiner = rule.logic === 'any' ? ' 或 ' : ' 且 '
  const summary = activeConditions.map(condition => formatPoolCondition(condition, catalog)).join(joiner)
  return rule.enabled ? summary : `已停用（${summary}）`
}

export type PoolFieldCatalog = {
  categories: Map<string, string>
  products: Map<string, string>
  productNames: string[]
  customerNames: string[]
  attributeKeys: string[]
  attributeLabels: Map<string, string>
  attributeValueLabels: Map<string, Map<string, string>>
}

export function collectRuleFieldCatalog(images: PoolImage[], publicProducts: ProductConfig[] = []): PoolFieldCatalog {
  const categories = new Map<string, string>()
  const products = new Map<string, string>()
  const productSet = new Set<string>()
  const customerSet = new Set<string>()
  const attributeLabels = new Map<string, string>()
  const attributeValueLabels = new Map<string, Map<string, string>>()
  for (const product of publicProducts) {
    products.set(product.id, product.title)
    productSet.add(product.title)
    if (product.category) categories.set(product.category.id, product.category.title)
    for (const option of product.options) {
      if (isCatalogSizeOption(option)) continue
      const key = normalizeComparable(option.name) === 'finish' ? '工艺' : option.name
      attributeLabels.set(key, option.label)
      const values = attributeValueLabels.get(key) ?? new Map<string, string>()
      for (const value of option.values) values.set(value.name, value.label)
      attributeValueLabels.set(key, values)
    }
  }

  for (const item of images) {
    const product = item.image.productName?.trim()
    if (product) productSet.add(product)
    const productId = item.image.productId
    if (productId && productId !== 'a' && !products.has(productId)) products.set(productId, product || productId)
    const customer = item.customer?.trim()
    if (customer) customerSet.add(customer)
    for (const [rawKey, rawValue] of Object.entries(item.image.attributes ?? {})) {
      const key = rawKey.trim()
      if (!key) continue
      const value = rawValue?.trim()
      const values = attributeValueLabels.get(key) ?? new Map<string, string>()
      attributeValueLabels.set(key, values)
      if (!value) continue
      if (!values.has(value)) values.set(value, value)
      for (const token of value.split(/[/,，;；|]/).map(part => part.trim()).filter(Boolean)) {
        if (!values.has(token)) values.set(token, token)
      }
    }
  }

  const sorted = (values: Iterable<string>) => [...values].sort((a, b) => a.localeCompare(b, 'zh-CN'))

  return {
    categories,
    products,
    productNames: sorted(productSet),
    customerNames: sorted(customerSet),
    attributeKeys: sorted(attributeValueLabels.keys()),
    attributeLabels,
    attributeValueLabels,
  }
}

export type AutoClassifyResult = {
  pools: ImpositionPool[]
  changed: boolean
  assignedCount: number
  unassignedCount: number
  assignmentsByPool: Record<string, number>
}

function findMatchingPoolIndexInSubtree(
  pool: ImpositionPool,
  item: PoolImage,
  indexById: Map<string, number>,
  childrenByParent: Map<string | undefined, ImpositionPool[]>,
  excludedByIndex?: Set<string>[],
): number {
  if (hasActivePoolRule(pool.rule) && !matchesPoolRule(item, pool.rule)) {
    return -1
  }
  const children = childrenByParent.get(pool.id) ?? []
  for (const child of children) {
    const childMatch = findMatchingPoolIndexInSubtree(child, item, indexById, childrenByParent, excludedByIndex)
    if (childMatch >= 0) return childMatch
  }
  const poolIndex = indexById.get(pool.id) ?? -1
  if (poolIndex < 0) return -1
  if (excludedByIndex && excludedByIndex[poolIndex]?.has(item.key)) return -1
  if (hasActivePoolRule(pool.rule)) return poolIndex
  return -1
}

function buildPoolHierarchyIndex(pools: ImpositionPool[]) {
  const indexById = new Map<string, number>()
  const byId = new Map<string, ImpositionPool>()
  pools.forEach((pool, index) => {
    indexById.set(pool.id, index)
    byId.set(pool.id, pool)
  })
  const childrenByParent = new Map<string | undefined, ImpositionPool[]>()
  for (const pool of pools) {
    const parentKey = pool.parentId && byId.has(pool.parentId) ? pool.parentId : undefined
    const list = childrenByParent.get(parentKey) ?? []
    list.push(pool)
    childrenByParent.set(parentKey, list)
  }
  return { indexById, childrenByParent }
}

/**
 * Classifies pending images into pools in hierarchical priority order:
 * for each root pool (in priority order), descendant sub-pools are matched first
 * (deepest first, respecting sibling order) and fall back to parent pools.
 * - `mode: 'unassigned'` (default): only classifies currently unassigned images and
 *   respects each pool's `manualExcludedKeys` so manual adjustments are preserved.
 * - `mode: 'all'`: re-evaluates every provided image from scratch according to
 *   current pool rules and clears `manualExcludedKeys` for those images.
 */
export function autoClassifyPools(
  pools: ImpositionPool[],
  images: PoolImage[],
  options: { mode?: 'unassigned' | 'all' } = {},
): AutoClassifyResult {
  const mode = options.mode ?? 'unassigned'
  const currentKeys = new Set(images.map(item => item.key))
  const assignmentsByPool: Record<string, number> = {}
  const { indexById, childrenByParent } = buildPoolHierarchyIndex(pools)
  const roots = childrenByParent.get(undefined) ?? []

  if (mode === 'all') {
    const nextKeyLists = pools.map(pool => pool.imageKeys.filter(key => !currentKeys.has(key)))
    const nextKeySets = nextKeyLists.map(keys => new Set(keys))
    let assignedCount = 0
    let unassignedCount = 0

    for (const item of images) {
      let targetIndex = -1
      for (const root of roots) {
        targetIndex = findMatchingPoolIndexInSubtree(root, item, indexById, childrenByParent)
        if (targetIndex >= 0) break
      }
      if (targetIndex >= 0) {
        if (!nextKeySets[targetIndex].has(item.key)) {
          nextKeySets[targetIndex].add(item.key)
          nextKeyLists[targetIndex].push(item.key)
        }
        assignedCount += 1
        const poolId = pools[targetIndex].id
        assignmentsByPool[poolId] = (assignmentsByPool[poolId] ?? 0) + 1
      } else {
        unassignedCount += 1
      }
    }

    let changed = false
    const nextPools = pools.map((pool, index) => {
      const nextKeys = nextKeyLists[index]
      const nextExcluded = (pool.manualExcludedKeys ?? []).filter(key => !currentKeys.has(key))
      const keysChanged = nextKeys.length !== pool.imageKeys.length
        || nextKeys.some((key, keyIndex) => key !== pool.imageKeys[keyIndex])
      const excludedChanged = nextExcluded.length !== (pool.manualExcludedKeys?.length ?? 0)
      if (keysChanged || excludedChanged) changed = true
      return {
        ...pool,
        imageKeys: nextKeys,
        ...(nextExcluded.length ? { manualExcludedKeys: nextExcluded } : { manualExcludedKeys: undefined }),
      }
    })

    return { pools: nextPools, changed, assignedCount, unassignedCount, assignmentsByPool }
  }

  // mode === 'unassigned': preserve all manual placements & exclusions
  const assignedKeys = new Set(pools.flatMap(pool => pool.imageKeys))
  const nextKeyLists = pools.map(pool => [...pool.imageKeys])
  const excludedSets = pools.map(pool => new Set(pool.manualExcludedKeys ?? []))
  let assignedCount = 0
  let unassignedCount = 0

  for (const item of images) {
    if (assignedKeys.has(item.key)) continue
    let targetIndex = -1
    for (const root of roots) {
      targetIndex = findMatchingPoolIndexInSubtree(root, item, indexById, childrenByParent, excludedSets)
      if (targetIndex >= 0) break
    }
    if (targetIndex >= 0) {
      nextKeyLists[targetIndex].push(item.key)
      assignedKeys.add(item.key)
      assignedCount += 1
      const poolId = pools[targetIndex].id
      assignmentsByPool[poolId] = (assignmentsByPool[poolId] ?? 0) + 1
    } else {
      unassignedCount += 1
    }
  }

  if (assignedCount === 0) {
    return { pools, changed: false, assignedCount: 0, unassignedCount, assignmentsByPool }
  }

  const nextPools = pools.map((pool, index) => ({
    ...pool,
    imageKeys: nextKeyLists[index],
  }))
  return { pools: nextPools, changed: true, assignedCount, unassignedCount, assignmentsByPool }
}

export function movePoolPriority(
  pools: ImpositionPool[],
  poolId: string,
  direction: 'up' | 'down',
): ImpositionPool[] {
  const index = pools.findIndex(pool => pool.id === poolId)
  if (index < 0) return pools
  const parentId = pools[index].parentId ?? undefined
  const siblingIndices = pools
    .map((pool, idx) => ((pool.parentId ?? undefined) === parentId ? idx : -1))
    .filter(idx => idx >= 0)
  const siblingPos = siblingIndices.indexOf(index)
  if (siblingPos < 0) return pools
  const targetSiblingPos = direction === 'up' ? siblingPos - 1 : siblingPos + 1
  if (targetSiblingPos < 0 || targetSiblingPos >= siblingIndices.length) return pools
  const targetIndex = siblingIndices[targetSiblingPos]
  const next = [...pools]
  const temp = next[index]
  next[index] = next[targetIndex]
  next[targetIndex] = temp
  return next
}

import type { ImpositionPool, PoolImage } from './impositionPoolStore'

export type PoolRuleFieldType = 'productName' | 'attribute' | 'paymentStatus' | 'customerName'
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

function readCandidateValue(item: PoolImage, condition: PoolRuleCondition): string {
  switch (condition.fieldType) {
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
      return matchedEntry ? matchedEntry[1] : ''
    }
  }
}

export function matchesPoolCondition(item: PoolImage, condition: PoolRuleCondition): boolean {
  if (!isConditionConfigured(condition)) return false
  const actualRaw = readCandidateValue(item, condition)
  const actual = normalizeComparable(actualRaw)

  if (isListOperator(condition.operator)) {
    const expectedList = (condition.values ?? [])
      .map(normalizeComparable)
      .filter(Boolean)
    if (!expectedList.length) return false
    const tokens = condition.fieldType === 'attribute' ? splitMultiTokens(actualRaw) : (actual ? [actual] : [])
    const matched = tokens.some(token => expectedList.includes(token))
    return condition.operator === 'in' ? matched : !matched
  }

  const expected = normalizeComparable(condition.value ?? '')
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

export function formatPoolCondition(condition: PoolRuleCondition): string {
  const fieldLabel = condition.fieldType === 'attribute'
    ? (condition.attributeKey?.trim() || '属性')
    : condition.fieldType === 'productName'
      ? '产品'
      : condition.fieldType === 'paymentStatus'
        ? '付款'
        : '客户'
  const opMeta = POOL_RULE_OPERATOR_OPTIONS.find(option => option.value === condition.operator)
  const opLabel = opMeta?.shortLabel ?? condition.operator
  if (isListOperator(condition.operator)) {
    const vals = (condition.values ?? []).filter(Boolean).map(v => condition.fieldType === 'paymentStatus' ? formatPaymentValue(v) : v)
    return `${fieldLabel} ${opLabel} [${vals.join('、')}]`
  }
  const val = condition.fieldType === 'paymentStatus'
    ? formatPaymentValue(condition.value ?? '')
    : (condition.value ?? '').trim()
  return `${fieldLabel} ${opLabel} ${val}`
}

export function summarizePoolRule(rule?: PoolClassificationRule): string {
  if (!rule || !rule.conditions.some(isConditionConfigured)) return '待配置'
  const activeConditions = rule.conditions.filter(isConditionConfigured)
  const joiner = rule.logic === 'any' ? ' 或 ' : ' 且 '
  const summary = activeConditions.map(formatPoolCondition).join(joiner)
  return rule.enabled ? summary : `已停用（${summary}）`
}

export type PoolFieldCatalog = {
  productNames: string[]
  customerNames: string[]
  attributeKeys: string[]
  attributeValues: Record<string, string[]>
}

export function collectRuleFieldCatalog(images: PoolImage[]): PoolFieldCatalog {
  const productSet = new Set<string>()
  const customerSet = new Set<string>()
  const attrKeySet = new Set<string>()
  const attrValueSets = new Map<string, Set<string>>()

  for (const item of images) {
    const product = item.image.productName?.trim()
    if (product) productSet.add(product)
    const customer = item.customer?.trim()
    if (customer) customerSet.add(customer)
    for (const [rawKey, rawValue] of Object.entries(item.image.attributes ?? {})) {
      const key = rawKey.trim()
      if (!key) continue
      attrKeySet.add(key)
      const value = rawValue?.trim()
      if (!value) continue
      let bucket = attrValueSets.get(key)
      if (!bucket) {
        bucket = new Set<string>()
        attrValueSets.set(key, bucket)
      }
      bucket.add(value)
      // Also expose individual slash-separated tokens (e.g. Finish: "Epoxy / Holographic")
      if (value.includes('/')) {
        for (const token of value.split('/').map(part => part.trim()).filter(Boolean)) {
          bucket.add(token)
        }
      }
    }
  }

  const attributeValues: Record<string, string[]> = {}
  for (const [key, set] of attrValueSets.entries()) {
    attributeValues[key] = [...set].sort((a, b) => a.localeCompare(b, 'zh-CN'))
  }

  return {
    productNames: [...productSet].sort((a, b) => a.localeCompare(b, 'zh-CN')),
    customerNames: [...customerSet].sort((a, b) => a.localeCompare(b, 'zh-CN')),
    attributeKeys: [...attrKeySet].sort((a, b) => a.localeCompare(b, 'zh-CN')),
    attributeValues,
  }
}

export type AutoClassifyResult = {
  pools: ImpositionPool[]
  changed: boolean
  assignedCount: number
  unassignedCount: number
  assignmentsByPool: Record<string, number>
}

/**
 * Classifies pending images into pools in pool priority order (index 0 first).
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

  if (mode === 'all') {
    const nextKeyLists = pools.map(pool => pool.imageKeys.filter(key => !currentKeys.has(key)))
    const nextKeySets = nextKeyLists.map(keys => new Set(keys))
    let assignedCount = 0
    let unassignedCount = 0

    for (const item of images) {
      const targetIndex = pools.findIndex(pool => matchesPoolRule(item, pool.rule))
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
    const targetIndex = pools.findIndex((pool, index) =>
      !excludedSets[index].has(item.key) && matchesPoolRule(item, pool.rule),
    )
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
  const targetIndex = direction === 'up' ? index - 1 : index + 1
  if (targetIndex < 0 || targetIndex >= pools.length) return pools
  const next = [...pools]
  const [moved] = next.splice(index, 1)
  next.splice(targetIndex, 0, moved)
  return next
}

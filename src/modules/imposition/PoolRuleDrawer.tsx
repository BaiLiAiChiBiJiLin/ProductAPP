import { useEffect, useMemo, useState } from 'react'
import { Alert, AutoComplete, Button, Drawer, Empty, Input, Radio, Select, Space, Switch, Tag, Tooltip } from 'antd'
import { ArrowDown, ArrowUp, Plus, Sparkles, Trash2 } from 'lucide-react'
import {
  createDefaultPoolRule,
  createEmptyPoolCondition,
  isConditionConfigured,
  isListOperator,
  matchesPoolRule,
  POOL_RULE_FIELD_OPTIONS,
  POOL_RULE_OPERATOR_OPTIONS,
  POOL_RULE_PAYMENT_OPTIONS,
  type PoolClassificationRule,
  type PoolFieldCatalog,
  type PoolRuleCondition,
  type PoolRuleFieldType,
  type PoolRuleOperator,
} from './impositionPoolRules'
import type { ImpositionPool, PoolImage } from './impositionPoolStore'

type Props = {
  pool?: ImpositionPool
  poolIndex: number
  totalPools: number
  allImages: PoolImage[]
  unassignedImages: PoolImage[]
  catalog: PoolFieldCatalog
  saving: boolean
  onClose: () => void
  onMovePriority: (direction: 'up' | 'down') => void
  onSave: (rule: PoolClassificationRule | undefined) => Promise<void>
}

export default function PoolRuleDrawer({
  pool,
  poolIndex,
  totalPools,
  allImages,
  unassignedImages,
  catalog,
  saving,
  onClose,
  onMovePriority,
  onSave,
}: Props) {
  const [draft, setDraft] = useState<PoolClassificationRule>(() => createDefaultPoolRule())
  const [validationError, setValidationError] = useState('')

  useEffect(() => {
    if (!pool) return
    setValidationError('')
    if (pool.rule) {
      setDraft({
        enabled: pool.rule.enabled,
        logic: pool.rule.logic,
        conditions: pool.rule.conditions.map(condition => ({
          ...condition,
          values: condition.values ? [...condition.values] : [],
        })),
      })
    } else {
      setDraft({
        enabled: true,
        logic: 'all',
        conditions: [createEmptyPoolCondition(catalog.attributeKeys[0])],
      })
    }
  }, [pool?.id])

  const previewRule = useMemo<PoolClassificationRule>(() => ({
    ...draft,
    enabled: true,
  }), [draft])

  const configuredCount = useMemo(
    () => draft.conditions.filter(isConditionConfigured).length,
    [draft.conditions],
  )

  const previewMatches = useMemo(() => {
    if (!configuredCount) return { allMatched: [] as PoolImage[], unassignedMatched: [] as PoolImage[] }
    const allMatched = allImages.filter(item => matchesPoolRule(item, previewRule))
    const unassignedMatched = unassignedImages.filter(item => matchesPoolRule(item, previewRule))
    return { allMatched, unassignedMatched }
  }, [allImages, unassignedImages, previewRule, configuredCount])

  const updateCondition = (id: string, patch: Partial<PoolRuleCondition>) => {
    setValidationError('')
    setDraft(current => ({
      ...current,
      conditions: current.conditions.map(condition => condition.id === id ? { ...condition, ...patch } : condition),
    }))
  }

  const changeFieldType = (condition: PoolRuleCondition, fieldType: PoolRuleFieldType) => {
    const nextAttrKey = fieldType === 'attribute'
      ? (condition.attributeKey || catalog.attributeKeys[0] || '')
      : undefined
    const nextValue = fieldType === 'paymentStatus' ? 'paid' : ''
    const nextValues = fieldType === 'paymentStatus' ? ['paid'] : []
    updateCondition(condition.id, {
      fieldType,
      attributeKey: nextAttrKey,
      value: isListOperator(condition.operator) ? '' : nextValue,
      values: isListOperator(condition.operator) ? nextValues : [],
    })
  }

  const changeOperator = (condition: PoolRuleCondition, operator: PoolRuleOperator) => {
    const wasList = isListOperator(condition.operator)
    const nowList = isListOperator(operator)
    if (wasList === nowList) {
      updateCondition(condition.id, { operator })
      return
    }
    if (nowList) {
      const seeded = condition.value?.trim() ? [condition.value.trim()] : []
      updateCondition(condition.id, { operator, value: '', values: seeded })
    } else {
      const seeded = condition.values?.[0] ?? (condition.fieldType === 'paymentStatus' ? 'paid' : '')
      updateCondition(condition.id, { operator, value: seeded, values: [] })
    }
  }

  const addCondition = (attributeKey?: string) => {
    setValidationError('')
    setDraft(current => ({
      ...current,
      conditions: [
        ...current.conditions,
        attributeKey
          ? { ...createEmptyPoolCondition(attributeKey), fieldType: 'attribute', attributeKey }
          : createEmptyPoolCondition(catalog.attributeKeys[0]),
      ],
    }))
  }

  const removeCondition = (id: string) => {
    setValidationError('')
    setDraft(current => ({
      ...current,
      conditions: current.conditions.filter(condition => condition.id !== id),
    }))
  }

  const candidateValuesFor = (condition: PoolRuleCondition): string[] => {
    if (condition.fieldType === 'productName') return catalog.productNames
    if (condition.fieldType === 'customerName') return catalog.customerNames
    if (condition.fieldType === 'attribute' && condition.attributeKey?.trim()) {
      const exact = catalog.attributeValues[condition.attributeKey.trim()]
      if (exact) return exact
      const lower = condition.attributeKey.trim().toLocaleLowerCase()
      const matchedKey = Object.keys(catalog.attributeValues).find(key => key.toLocaleLowerCase() === lower)
      return matchedKey ? catalog.attributeValues[matchedKey] : []
    }
    return []
  }

  const handleSave = async () => {
    const validConditions = draft.conditions
      .filter(isConditionConfigured)
      .map(condition => ({
        id: condition.id,
        fieldType: condition.fieldType,
        ...(condition.fieldType === 'attribute' ? { attributeKey: condition.attributeKey?.trim() } : {}),
        operator: condition.operator,
        ...(isListOperator(condition.operator)
          ? { values: [...new Set((condition.values ?? []).map(v => v.trim()).filter(Boolean))] }
          : { value: (condition.value ?? '').trim() }),
      }))

    if (draft.enabled && !validConditions.length) {
      setValidationError('启用自动分类前，请至少填写一条完整的匹配条件。')
      return
    }
    const nextRule: PoolClassificationRule | undefined = validConditions.length
      ? { enabled: draft.enabled, logic: draft.logic, conditions: validConditions }
      : undefined
    await onSave(nextRule)
  }

  return (
    <Drawer
      title={pool ? `${pool.name} · 自动分类规则` : '自动分类规则'}
      open={Boolean(pool)}
      onClose={onClose}
      width={560}
      destroyOnHidden
      footer={
        <div className="pool-rule-footer">
          <Button
            danger
            type="text"
            disabled={saving || !pool?.rule}
            onClick={() => void onSave(undefined)}
          >
            清空规则
          </Button>
          <Space>
            <Button disabled={saving} onClick={onClose}>取消</Button>
            <Button type="primary" loading={saving} onClick={() => void handleSave()}>
              保存并自动归池
            </Button>
          </Space>
        </div>
      }
    >
      <div className="pool-rule-drawer">
        {validationError && <Alert type="error" showIcon message={validationError} />}

        <div className="pool-rule-top-bar">
          <label className="pool-rule-enable-toggle">
            <span>启用自动分类</span>
            <Switch
              aria-label="启用自动分类"
              checked={draft.enabled}
              onChange={checked => {
                setValidationError('')
                setDraft(current => ({ ...current, enabled: checked }))
              }}
            />
          </label>
          <div className="pool-rule-priority-bar">
            <span>
              匹配优先级：<strong>第 {poolIndex + 1} / {totalPools} 位</strong>
            </span>
            <Tooltip title="提高优先级（更早匹配）">
              <Button
                size="small"
                icon={<ArrowUp size={13} />}
                aria-label="上移优先级"
                disabled={saving || poolIndex <= 0}
                onClick={() => onMovePriority('up')}
              />
            </Tooltip>
            <Tooltip title="降低优先级（靠后匹配）">
              <Button
                size="small"
                icon={<ArrowDown size={13} />}
                aria-label="下移优先级"
                disabled={saving || poolIndex < 0 || poolIndex >= totalPools - 1}
                onClick={() => onMovePriority('down')}
              />
            </Tooltip>
          </div>
        </div>

        <Alert
          type="info"
          showIcon
          message="优先级与手工调整说明"
          description="新订单进入或刷新拼版池时，会按池子优先级从上到下依次匹配首个命中的池子。已手工归池或手工移出的图片会保留你的调整，如需全量重算可点击顶部「按规则重新分类」。"
        />

        <div className="pool-rule-logic-row">
          <span>条件组合方式：</span>
          <Radio.Group
            size="small"
            optionType="button"
            buttonStyle="solid"
            value={draft.logic}
            onChange={event => setDraft(current => ({ ...current, logic: event.target.value }))}
            options={[
              { value: 'all', label: '满足全部条件（且）' },
              { value: 'any', label: '满足任一条件（或）' },
            ]}
          />
        </div>

        <div className="pool-rule-conditions">
          {!draft.conditions.length ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无分类条件，点击下方按钮添加" />
          ) : (
            draft.conditions.map((condition, index) => {
              const candidates = candidateValuesFor(condition)
              const listOp = isListOperator(condition.operator)
              return (
                <div className="pool-rule-condition-card" key={condition.id}>
                  <div className="pool-rule-condition-row">
                    <span className="pool-rule-condition-index">#{index + 1}</span>
                    <Select
                      size="small"
                      aria-label={`条件 ${index + 1} 匹配字段`}
                      style={{ width: 108 }}
                      value={condition.fieldType}
                      options={POOL_RULE_FIELD_OPTIONS}
                      onChange={value => changeFieldType(condition, value)}
                    />
                    {condition.fieldType === 'attribute' && (
                      <AutoComplete
                        style={{ flex: 1, minWidth: 120 }}
                        value={condition.attributeKey ?? ''}
                        options={catalog.attributeKeys.map(key => ({ value: key, label: key }))}
                        filterOption={(input, option) =>
                          String(option?.value ?? '').toLocaleLowerCase().includes(input.trim().toLocaleLowerCase())
                        }
                        placeholder="属性名，如 Finish"
                        onChange={value => updateCondition(condition.id, { attributeKey: value })}
                      >
                        <Input size="small" aria-label={`条件 ${index + 1} 属性名`} />
                      </AutoComplete>
                    )}
                    <Select
                      size="small"
                      aria-label={`条件 ${index + 1} 操作符`}
                      style={{ width: 104 }}
                      value={condition.operator}
                      options={POOL_RULE_OPERATOR_OPTIONS.map(option => ({ value: option.value, label: option.label }))}
                      onChange={value => changeOperator(condition, value)}
                    />
                    <Button
                      size="small"
                      type="text"
                      danger
                      aria-label={`删除条件 ${index + 1}`}
                      icon={<Trash2 size={14} />}
                      onClick={() => removeCondition(condition.id)}
                    />
                  </div>
                  <div className="pool-rule-condition-value">
                    {condition.fieldType === 'paymentStatus' ? (
                      <Select
                        size="small"
                        style={{ width: '100%' }}
                        aria-label={`条件 ${index + 1} 匹配值`}
                        mode={listOp ? 'multiple' : undefined}
                        placeholder="选择付款状态"
                        value={listOp ? (condition.values ?? []) : (condition.value || undefined)}
                        options={[...POOL_RULE_PAYMENT_OPTIONS]}
                        onChange={value =>
                          listOp
                            ? updateCondition(condition.id, { values: Array.isArray(value) ? value : [value] })
                            : updateCondition(condition.id, { value: String(value ?? '') })
                        }
                      />
                    ) : listOp ? (
                      <Select
                        size="small"
                        mode="tags"
                        style={{ width: '100%' }}
                        aria-label={`条件 ${index + 1} 匹配值列表`}
                        placeholder="选择现有值或直接输入后回车（可多选）"
                        value={condition.values ?? []}
                        options={candidates.map(val => ({ value: val, label: val }))}
                        onChange={values => updateCondition(condition.id, { values })}
                      />
                    ) : (
                      <AutoComplete
                        style={{ width: '100%' }}
                        value={condition.value ?? ''}
                        options={candidates.map(val => ({ value: val, label: val }))}
                        filterOption={(input, option) =>
                          String(option?.value ?? '').toLocaleLowerCase().includes(input.trim().toLocaleLowerCase())
                        }
                        placeholder="选择现有值或直接输入匹配内容"
                        onChange={value => updateCondition(condition.id, { value })}
                      >
                        <Input size="small" aria-label={`条件 ${index + 1} 匹配值`} />
                      </AutoComplete>
                    )}
                  </div>
                </div>
              )
            })
          )}
          <Button type="dashed" block icon={<Plus size={14} />} onClick={() => addCondition()}>
            添加条件
          </Button>
        </div>

        <div className="pool-rule-preview">
          <div className="pool-rule-preview-header">
            <Sparkles size={14} />
            <strong>实时匹配预览</strong>
          </div>
          {!configuredCount ? (
            <p className="pool-muted">完善至少一条条件后，可立即预览命中的待拼版图片数量。</p>
          ) : (
            <>
              <p>
                预计可自动归入 <strong>{previewMatches.unassignedMatched.length}</strong> 张「待分类」图片
                （全部待拼版图片中共命中 <strong>{previewMatches.allMatched.length}</strong> 张
                {!draft.enabled && '；当前开关为停用状态'}）
              </p>
              {previewMatches.allMatched.length > 0 && (
                <div className="pool-rule-preview-samples">
                  {previewMatches.allMatched.slice(0, 6).map(item => (
                    <Tag key={item.key} title={`${item.customer} · ${item.image.name}`}>
                      {item.customer} · {item.image.name}
                    </Tag>
                  ))}
                  {previewMatches.allMatched.length > 6 && (
                    <Tag color="blue">+{previewMatches.allMatched.length - 6} 张</Tag>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        <div className="pool-rule-catalog">
          <h3>当前待拼版图片中的可用属性字段</h3>
          <p className="pool-muted">点击任意属性标签可快速添加一条该属性的条件：</p>
          <div className="pool-field-tags">
            {catalog.attributeKeys.length ? (
              catalog.attributeKeys.map(field => (
                <Tag
                  key={field}
                  color="blue"
                  style={{ cursor: 'pointer' }}
                  onClick={() => addCondition(field)}
                >
                  + {field}
                </Tag>
              ))
            ) : (
              <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无图片属性字段" />
            )}
          </div>
        </div>
      </div>
    </Drawer>
  )
}

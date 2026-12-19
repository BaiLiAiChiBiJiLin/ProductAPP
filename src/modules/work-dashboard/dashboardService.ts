import { invoke, storageMode } from '../../services/backend'
import { getImageEditActivity, type ImageEditWorkItem } from '../image-edit/workActivity'
import type { DashboardRole } from './dashboardRoles'

export type DashboardScope = DashboardRole | 'overall'

export type DashboardStage =
  | 'review'
  | 'classify'
  | 'queued'
  | 'imposing'
  | 'artwork-pending'
  | 'artwork-failed'

export type DashboardStageSummary = {
  id: DashboardStage
  role: DashboardRole
  label: string
  count: number
  age: string | null
}

export type DashboardAttentionItem = {
  stage: DashboardStage
  label: string
  subject: string
  detail: string
  urgency: 'high' | 'watch'
}

export type DashboardTrendDay = {
  date: string
  added: number
  finished: number
}

export type DashboardSnapshot = {
  scope: DashboardScope
  localOnly: false
  stages: DashboardStageSummary[]
  attention: DashboardAttentionItem[]
  trend: DashboardTrendDay[]
  today: DashboardTrendDay & { pending: number }
  mostBacklogged: DashboardStageSummary | null
  start: string
  finish: string
  refreshedAt: string
}

type LocalDashboardWorkflow = {
  scope: 'image-edit' | 'cutting'
  localOnly: true
  workflow: string[]
  refreshedAt: string
}

export type DashboardResponse = DashboardSnapshot | LocalDashboardWorkflow

export async function loadWorkDashboard(): Promise<DashboardResponse | null> {
  if (!(await storageMode()).shared) return null
  return invoke<DashboardResponse | null>('get_work_dashboard')
}

export function loadImageEditDashboard(scope: string, queue: readonly ImageEditWorkItem[], now: Date): DashboardSnapshot {
  const trend = getImageEditActivity(scope, now)
  const waiting = queue.filter(item => !item.error)
  const failed = queue.filter(item => item.error)
  const age = (items: readonly ImageEditWorkItem[]) => {
    const oldest = items.reduce((timestamp, item) => Math.min(timestamp, item.importedAt), Infinity)
    if (!Number.isFinite(oldest)) return null
    const minutes = Math.floor((now.getTime() - oldest) / 60_000)
    if (minutes < 1) return '1 分钟内'
    if (minutes < 60) return `${minutes} 分钟前`
    const hours = Math.floor(minutes / 60)
    return hours < 24 ? `${hours} 小时前` : `${Math.floor(hours / 24)} 天前`
  }
  const stages: DashboardStageSummary[] = [
    { id: 'artwork-pending', role: 'image-edit', label: '待交接', count: waiting.length, age: age(waiting) },
    { id: 'artwork-failed', role: 'image-edit', label: '交接失败', count: failed.length, age: age(failed) },
  ]
  const attention: DashboardAttentionItem[] = queue.map(item => ({
    stage: item.error ? 'artwork-failed' : 'artwork-pending',
    label: item.error ? '交接失败' : '待交接',
    subject: item.fileName,
    detail: item.error ?? '',
    urgency: item.error ? 'high' : 'watch',
  }))
  return {
    scope: 'image-edit', localOnly: false, stages, attention, trend,
    today: { ...trend[6], pending: queue.length },
    mostBacklogged: waiting.length >= failed.length ? stages[0] : stages[1],
    start: '已成功导入编辑器',
    finish: '已交给示意图',
    refreshedAt: now.toISOString(),
  }
}

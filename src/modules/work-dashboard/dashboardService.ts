import { invoke } from '../../services/backend'
import type { DashboardRole } from './dashboardRoles'

export type DashboardScope = DashboardRole | 'overall'

export type DashboardStage =
  | 'editing'
  | 'review'
  | 'classify'
  | 'queued'
  | 'imposing'
  | 'cut-queue'
  | 'cut-program'

export type DashboardStageSummary = {
  id: DashboardStage
  role: DashboardRole
  label: string
  count: number
  wait: string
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
  pending: number
}

export type DashboardSnapshot = {
  scope: DashboardScope
  localOnly?: boolean
  stages: DashboardStageSummary[]
  attention: DashboardAttentionItem[]
  trend: DashboardTrendDay[]
  today: DashboardTrendDay
  mostBacklogged: DashboardStageSummary | null
  start: string
  finish: string
  refreshedAt: string
}

export function loadWorkDashboard(): Promise<DashboardSnapshot | null> {
  return invoke<DashboardSnapshot | null>('get_work_dashboard')
}

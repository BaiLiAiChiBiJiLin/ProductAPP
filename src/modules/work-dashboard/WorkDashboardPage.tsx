import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, Button, Spin } from 'antd'
import { ArrowDownLeft, ArrowUpRight, ChevronRight, CircleAlert, Clock3, Monitor, RefreshCw } from 'lucide-react'
import ModulePage from '../../components/ModulePage'
import { formatCloudAuthError } from '../../services/cloudAuth'
import DashboardRolesModal from './DashboardRolesModal'
import { dashboardRoleLabels } from './dashboardRoles'
import type { ImageEditWorkItem } from '../image-edit/workActivity'
import {
  loadImageEditDashboard,
  loadWorkDashboard,
  type DashboardResponse,
  type DashboardScope,
  type DashboardSnapshot,
  type DashboardStage,
} from './dashboardService'
import './work-dashboard.css'

export const workDashboardModule = { id: 'work-dashboard', label: '工作看板' }

const refreshTimeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
const metricFormat = new Intl.NumberFormat('zh-CN')

type Props = {
  scope?: DashboardScope
  onReloadScope?: () => Promise<void>
  imageEditScope?: string
  imageEditQueue?: ImageEditWorkItem[]
  onOpenImageEdit?: () => void
}

export default function WorkDashboardPage({ scope, onReloadScope, imageEditScope, imageEditQueue, onOpenImageEdit }: Props) {
  const [snapshot, setSnapshot] = useState<DashboardResponse | null>(null)
  const [loading, setLoading] = useState(Boolean(scope))
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState('')
  const [rolesOpen, setRolesOpen] = useState(false)
  const [lastRefresh, setLastRefresh] = useState<Date | null>(null)
  const localImageScope = scope === 'image-edit' ? imageEditScope : undefined

  const fetchDashboard = useCallback(async (isInitial: boolean) => {
    if (isInitial) setLoading(true)
    else setRefreshing(true)
    setRefreshError('')
    try {
      if (!isInitial) await onReloadScope?.()
      if (localImageScope) {
        setLastRefresh(new Date())
        return
      }
      const next = await loadWorkDashboard()
      setSnapshot(next)
      setLastRefresh(next ? new Date(next.refreshedAt) : null)
    } catch (error) {
      setRefreshError(formatCloudAuthError(error))
    } finally {
      if (isInitial) setLoading(false)
      else setRefreshing(false)
    }
  }, [onReloadScope, localImageScope])

  useEffect(() => {
    if (!scope) {
      setSnapshot(null)
      setLoading(false)
      return
    }
    void fetchDashboard(true)
  }, [scope, fetchDashboard])

  async function refresh() {
    if (refreshing || loading) return
    await fetchDashboard(false)
  }

  const editorDashboard = localImageScope ? loadImageEditDashboard(localImageScope, imageEditQueue ?? [], new Date()) : undefined
  const effectiveScope = editorDashboard?.scope ?? snapshot?.scope ?? scope

  return (
    <ModulePage
      title={workDashboardModule.label}
      description={effectiveScope === 'overall'
        ? '生产总览 · 示意图审核至拼版完成'
        : effectiveScope === 'schematic' || effectiveScope === 'imposition'
          ? `${dashboardRoleLabels[effectiveScope]}岗位 · 共享任务`
          : effectiveScope ? `我的${dashboardRoleLabels[effectiveScope]}工作${editorDashboard ? ' · 本机记录' : ''}` : '查看岗位工作进度'}
      actions={
        <div className="work-dashboard-actions">
          {lastRefresh && (
            <div className="work-dashboard-refresh-meta">
              <span className="work-dashboard-refresh-time" role="status" aria-label="看板刷新时间">
                上次刷新 <time dateTime={lastRefresh.toISOString()}>{refreshTimeFormat.format(lastRefresh)}</time>
              </span>
            </div>
          )}
          {effectiveScope === 'overall' && <Button onClick={() => setRolesOpen(true)}>岗位分配</Button>}
          {editorDashboard && onOpenImageEdit && <Button onClick={onOpenImageEdit}>打开图片编辑</Button>}
          <Button className="work-dashboard-refresh-button" type="primary" icon={<RefreshCw size={15} aria-hidden="true" />} loading={refreshing} disabled={loading} onClick={() => void refresh()}>刷新</Button>
        </div>
      }
      notice={refreshError && <Alert type="error" showIcon message={`读取看板失败：${refreshError}`} />}
    >
      {!effectiveScope ? (
        <Alert type="info" showIcon message="还未分配看板岗位" description="请联系管理员分配岗位，完成后点击「刷新」。" />
      ) : editorDashboard ? (
        <DashboardContents snapshot={editorDashboard} overall={false} />
      ) : loading && !snapshot ? (
        <div className="work-dashboard-loading" role="status"><Spin /><span>正在加载看板数据…</span></div>
      ) : snapshot?.localOnly ? (
        <section className="work-dashboard-local work-dashboard-panel" aria-labelledby="work-dashboard-local-title">
          <header className="work-dashboard-local-heading">
            <span className="work-dashboard-local-icon"><Monitor size={22} aria-hidden="true" /></span>
            <div>
              <h2 id="work-dashboard-local-title">本地工作流程</h2>
              <p>此岗位的工作在本机处理，批次统计待接入。</p>
            </div>
          </header>
          <ol className="work-dashboard-local-steps">
            {snapshot.workflow.map(step => <li key={step}>{step}</li>)}
          </ol>
        </section>
      ) : snapshot ? (
        <DashboardContents snapshot={snapshot} overall={effectiveScope === 'overall'} />
      ) : (
        <Alert type="info" showIcon message="暂无看板数据" description="请点击右上角「刷新」重试。" />
      )}
      {effectiveScope === 'overall' && rolesOpen && <DashboardRolesModal onClose={() => setRolesOpen(false)} />}
    </ModulePage>
  )
}

export function DashboardContents({ snapshot, overall }: { snapshot: DashboardSnapshot; overall: boolean }) {
  const { stages, attention, trend, today, mostBacklogged, start, finish } = snapshot
  const [selectedStage, setSelectedStage] = useState<DashboardStage>()
  const [selectedDay, setSelectedDay] = useState<string>()
  const attentionPanel = useRef<HTMLElement>(null)
  const isImageEdit = snapshot.scope === 'image-edit'
  const unit = isImageEdit ? '张' : '批'

  const selectedTrend = trend.find(day => day.date === selectedDay) ?? today
  const selectedStageLabel = stages.find(stage => stage.id === selectedStage)?.label
  const filteredAttention = selectedStageLabel ? attention.filter(item => item.stage === selectedStage) : attention
  const visibleAttention = [...filteredAttention].sort((first, second) => Number(second.urgency === 'high') - Number(first.urgency === 'high'))
  const attentionTitle = overall ? '需要协调' : '岗位待处理'
  const peak = Math.max(1, ...trend.flatMap(day => [day.added, day.finished]))
  const chartMax = Math.ceil(peak / 4) * 4
  const maxStageCount = mostBacklogged?.count ?? 0

  return (
    <div className="work-dashboard">
      <section className="work-dashboard-overview" aria-labelledby="work-dashboard-overview-title">
        <header className="work-dashboard-overview-heading">
          <h2 id="work-dashboard-overview-title">今日总览</h2>
          <span>{today.date}</span>
        </header>
        <div className="work-dashboard-workload">
          <p>{isImageEdit ? '待交接图稿' : '当前未完成'}</p>
          <strong>{metricFormat.format(today.pending)}<span>{unit}</span></strong>
        </div>
        <dl className="work-dashboard-metrics">
          <div>
            <dt><ArrowDownLeft size={15} aria-hidden="true" />{isImageEdit ? '今日导入' : overall ? '今日新增' : '今日收到'}</dt>
            <dd><strong>{metricFormat.format(today.added)} {unit}</strong><span>{start}</span></dd>
          </div>
          <div>
            <dt><ArrowUpRight size={15} aria-hidden="true" />{isImageEdit ? '今日交接' : '今日完成'}</dt>
            <dd><strong>{metricFormat.format(today.finished)} {unit}</strong><span>{finish}</span></dd>
          </div>
        </dl>
      </section>

      <section ref={attentionPanel} className="work-dashboard-panel work-dashboard-attention" aria-labelledby="work-dashboard-attention-title">
        <header className="work-dashboard-panel-heading">
          <h2 id="work-dashboard-attention-title">{attentionTitle}</h2>
          {selectedStageLabel ? <button type="button" className="work-dashboard-reset" onClick={() => setSelectedStage(undefined)}>查看全部</button> : <span className="work-dashboard-attention-count">{attention.length} 项</span>}
        </header>
        <div aria-live="polite">
          {selectedStageLabel && <p className="work-dashboard-filter">{selectedStageLabel} · {visibleAttention.length} 项待处理</p>}
          {visibleAttention.length ? (
            <ul className="work-dashboard-issues">
              {visibleAttention.map((item, index) => (
                <li key={`${item.stage}-${item.subject}-${index}`} className={`urgency-${item.urgency}`}>
                  <span className="work-dashboard-issue-icon" aria-hidden="true">{item.urgency === 'high' ? <CircleAlert size={18} /> : <Clock3 size={17} />}</span>
                  <div>
                    <span className="work-dashboard-issue-status">{item.label}</span>
                    <strong>{item.subject}</strong>
                    {item.detail && <p>{item.detail}</p>}
                  </div>
                </li>
              ))}
            </ul>
          ) : <p className="work-dashboard-empty">{isImageEdit && !selectedStageLabel ? '当前没有待交接图稿。导入的图稿会显示在这里。' : '暂无待处理事项。'}</p>}
        </div>
      </section>

      <section className="work-dashboard-panel work-dashboard-flow" aria-labelledby="work-dashboard-flow-title">
        <header className="work-dashboard-panel-heading">
          <h2 id="work-dashboard-flow-title">{overall ? '各环节积压' : '岗位工作进度'}</h2>
        </header>
        <ul className="work-dashboard-stages">
          {stages.map(stage => (
            <li key={stage.id}>
              <button type="button" aria-pressed={selectedStage === stage.id}
                onClick={() => {
                  setSelectedStage(current => current === stage.id ? undefined : stage.id)
                  attentionPanel.current?.scrollIntoView?.({ block: 'nearest' })
                }}>
                <strong>{stage.label}</strong>
                <span className="work-dashboard-stage-count">{metricFormat.format(stage.count)} {unit}</span>
                <span className="work-dashboard-stage-track" aria-hidden="true">
                  <span style={{ width: `${maxStageCount > 0 ? (stage.count / maxStageCount) * 100 : 0}%` }} />
                </span>
                {stage.age && <span className="work-dashboard-stage-wait">最早记录 · {stage.age}</span>}
                <ChevronRight className="work-dashboard-stage-arrow" size={15} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      </section>

      <section className="work-dashboard-panel work-dashboard-trend" aria-labelledby="work-dashboard-trend-title">
        <header className="work-dashboard-panel-heading">
          <h2 id="work-dashboard-trend-title">近 7 天流转</h2>
          <div className="work-dashboard-legend"><span>{isImageEdit ? '导入' : '新增'}</span><span>{isImageEdit ? '交接' : '完成'}</span></div>
        </header>
        <div className="work-dashboard-chart" role="group" aria-label={isImageEdit ? '每日导入和交接图稿' : '每日新增和完成批次'}>
          <div className="work-dashboard-chart-scale" aria-hidden="true">
            <span>{chartMax}</span><span>{chartMax / 2}</span><span>0</span>
          </div>
          <div className="work-dashboard-chart-days">
            {trend.map(day => (
              <button className="work-dashboard-day" key={day.date} type="button" aria-pressed={day.date === selectedTrend.date}
                aria-label={`${day.date} ${isImageEdit ? '导入' : '新增'} ${day.added} ${unit}，${isImageEdit ? '交接' : '完成'} ${day.finished} ${unit}`}
                onClick={() => setSelectedDay(day.date)}>
                <span className="work-dashboard-bars" aria-hidden="true">
                  <span style={{ height: `${(day.added / chartMax) * 100}%` }} />
                  <span style={{ height: `${(day.finished / chartMax) * 100}%` }} />
                </span>
                <span>{day.date}</span>
              </button>
            ))}
          </div>
        </div>
        <p className="work-dashboard-trend-summary" aria-live="polite">
          <strong>{selectedTrend.date}</strong><span>{isImageEdit ? '导入' : '新增'} <b>{selectedTrend.added}</b> {unit}</span><span>{isImageEdit ? '交接' : '完成'} <b>{selectedTrend.finished}</b> {unit}</span>
          {selectedTrend.date === today.date && <span>{isImageEdit ? '待交接' : '当前未完成'} <b>{today.pending}</b> {unit}</span>}
        </p>
      </section>
    </div>
  )
}

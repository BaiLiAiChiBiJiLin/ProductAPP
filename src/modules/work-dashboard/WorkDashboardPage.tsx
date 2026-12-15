import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, Button, Spin } from 'antd'
import { AlertTriangle, ArrowDownToLine, ArrowRight, CheckCircle2, Clock3, Layers3, Plus, RefreshCw } from 'lucide-react'
import ModulePage from '../../components/ModulePage'
import { formatCloudAuthError } from '../../services/cloudAuth'
import DashboardRolesModal from './DashboardRolesModal'
import { dashboardRoleLabels } from './dashboardRoles'
import {
  loadWorkDashboard,
  type DashboardScope,
  type DashboardSnapshot,
  type DashboardStage,
} from './dashboardService'
import './work-dashboard.css'

export const workDashboardModule = { id: 'work-dashboard', label: '工作看板' }

const refreshTimeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })

type Props = { scope?: DashboardScope; onReloadScope?: () => Promise<void> }

export default function WorkDashboardPage({ scope, onReloadScope }: Props) {
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null)
  const [loading, setLoading] = useState(Boolean(scope))
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState('')
  const [rolesOpen, setRolesOpen] = useState(false)
  const [lastRefresh, setLastRefresh] = useState<Date | null>(null)

  const fetchDashboard = useCallback(async (isInitial: boolean) => {
    if (isInitial) setLoading(true)
    else setRefreshing(true)
    setRefreshError('')
    try {
      if (!isInitial) await onReloadScope?.()
      const next = await loadWorkDashboard()
      setSnapshot(next)
      setLastRefresh(next?.refreshedAt ? new Date(next.refreshedAt) : new Date())
    } catch (error) {
      setRefreshError(formatCloudAuthError(error))
    } finally {
      if (isInitial) setLoading(false)
      else setRefreshing(false)
    }
  }, [onReloadScope])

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

  const effectiveScope = snapshot?.scope ?? scope

  return (
    <ModulePage
      title={workDashboardModule.label}
      description={effectiveScope === 'overall'
        ? '全局总览 · 从示意图审核到生产拼版完成'
        : effectiveScope ? `我的${dashboardRoleLabels[effectiveScope]}工作 · 实时共享数据` : '查看分配给我的工作'}
      actions={
        <div className="work-dashboard-actions">
          {lastRefresh && (
            <div className="work-dashboard-refresh-meta">
              <span className="work-dashboard-refresh-time" role="status" aria-label="看板刷新时间">
                上次刷新 <time dateTime={lastRefresh.toISOString()}>{refreshTimeFormat.format(lastRefresh)}</time>
              </span>
            </div>
          )}
          <Button icon={<RefreshCw size={15} aria-hidden="true" />} loading={refreshing} disabled={loading} onClick={() => void refresh()}>刷新</Button>
          {effectiveScope === 'overall' && <Button onClick={() => setRolesOpen(true)}>岗位分配</Button>}
        </div>
      }
      notice={
        <>
          {refreshError && <Alert type="error" showIcon message={`刷新失败：${refreshError}`} />}
          {snapshot?.localOnly && effectiveScope && (
            <Alert
              type="info"
              showIcon
              message={`「${dashboardRoleLabels[effectiveScope as keyof typeof dashboardRoleLabels]}」为本地工作流`}
              description="当前环节的图稿编辑或切割加工文件在本地处理，暂未接入云端批次统计。"
            />
          )}
        </>
      }
    >
      {!effectiveScope ? (
        <Alert type="info" showIcon message="还未分配看板岗位" description="请联系管理员分配岗位，完成后点击「刷新」。" />
      ) : loading && !snapshot ? (
        <div className="work-dashboard-loading"><Spin tip="正在加载看板数据..." /></div>
      ) : snapshot ? (
        <DashboardContents snapshot={snapshot} overall={effectiveScope === 'overall'} />
      ) : (
        <Alert type="info" showIcon message="暂无看板数据" description="请点击右上角「刷新」重试。" />
      )}
      {effectiveScope === 'overall' && rolesOpen && <DashboardRolesModal onClose={() => setRolesOpen(false)} />}
    </ModulePage>
  )
}

function DashboardContents({ snapshot, overall }: { snapshot: DashboardSnapshot; overall: boolean }) {
  const { stages, attention, trend, today, mostBacklogged, start, finish } = snapshot
  const [selectedStage, setSelectedStage] = useState<DashboardStage>()
  const [selectedDay, setSelectedDay] = useState(today.date)
  const attentionPanel = useRef<HTMLElement>(null)

  useEffect(() => {
    setSelectedDay(today.date)
    setSelectedStage(undefined)
  }, [today.date, snapshot.refreshedAt])

  const selectedTrend = trend.find(day => day.date === selectedDay) ?? today
  const selectedStageLabel = stages.find(stage => stage.id === selectedStage)?.label
  const visibleAttention = selectedStage ? attention.filter(item => item.stage === selectedStage) : attention
  const attentionTitle = overall ? '需要协调' : '需要我处理'
  const delta = today.added - today.finished
  const deltaText = delta >= 0 ? `较昨日增加 ${delta} 批` : `较昨日减少 ${Math.abs(delta)} 批`
  const metrics = [
    { label: overall ? '今日新增' : '今日收到', value: today.added, detail: start, icon: Plus, color: 'blue' },
    { label: '今日完成', value: today.finished, detail: finish, icon: CheckCircle2, color: 'green' },
    { label: '当前未完成', value: today.pending, detail: deltaText, icon: Layers3, color: 'indigo' },
    { label: attentionTitle, value: attention.length, detail: `含 ${attention.filter(item => item.urgency === 'high').length} 批优先处理`, icon: AlertTriangle, color: 'amber' },
  ]
  const chartMax = Math.max(1, ...trend.flatMap(day => [day.added, day.finished]))
  const maxStageCount = mostBacklogged?.count ?? 0

  return (
    <div className="work-dashboard">
      <section className="work-dashboard-metrics" aria-label="今日总览">
        {metrics.map(({ label, value, detail, icon: Icon, color }) => (
          <article className={`work-dashboard-metric tone-${color}`} key={label}>
            <div className="work-dashboard-metric-heading"><h2>{label}</h2><span><Icon size={17} aria-hidden="true" /></span></div>
            <div className="work-dashboard-metric-number">{value}<span>批</span></div>
            <p>{detail}</p>
          </article>
        ))}
      </section>

      <section className="work-dashboard-panel work-dashboard-flow" aria-labelledby="work-dashboard-flow-title">
        <header className="work-dashboard-panel-heading">
          <h2 id="work-dashboard-flow-title">{overall ? '各环节积压' : '我的工作进度'}</h2>
          <span>共 {today.pending} 批未完成</span>
        </header>
        <div className="work-dashboard-bottleneck">
          <ArrowDownToLine size={17} aria-hidden="true" />
          {mostBacklogged && mostBacklogged.count > 0 ? (
            <div><strong>积压最多 · {mostBacklogged.label}</strong><span>{mostBacklogged.count} 批未完成，最久 {mostBacklogged.wait}</span></div>
          ) : (
            <div><strong>当前无积压</strong><span>各环节均无待处理批次</span></div>
          )}
        </div>
        <ul className="work-dashboard-stages">
          {stages.map(stage => (
            <li key={stage.id}>
              <button type="button" aria-pressed={selectedStage === stage.id}
                onClick={() => {
                  setSelectedStage(current => current === stage.id ? undefined : stage.id)
                  attentionPanel.current?.scrollIntoView?.({ block: 'nearest' })
                }}>
                <strong>{stage.label}</strong>
                <span className="work-dashboard-stage-track" aria-hidden="true">
                  <span className={mostBacklogged && stage.count > 0 && stage.id === mostBacklogged.id ? 'is-bottleneck' : undefined}
                    style={{ width: `${maxStageCount > 0 ? (stage.count / maxStageCount) * 100 : 0}%` }} />
                </span>
                <span className="work-dashboard-stage-count">{stage.count} 批</span>
                <span className="work-dashboard-stage-wait"><Clock3 size={13} aria-hidden="true" />{stage.count > 0 ? `最久 ${stage.wait}` : '—'}</span>
                <ArrowRight className="work-dashboard-stage-arrow" size={14} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      </section>

      <section ref={attentionPanel} className="work-dashboard-panel work-dashboard-attention" aria-labelledby="work-dashboard-attention-title">
        <header className="work-dashboard-panel-heading">
          <h2 id="work-dashboard-attention-title">{attentionTitle}</h2>
          {selectedStage ? <button type="button" className="work-dashboard-reset" onClick={() => setSelectedStage(undefined)}>查看全部</button> : <span>{attention.length} 批待处理</span>}
        </header>
        <div aria-live="polite">
          {selectedStageLabel && <p className="work-dashboard-filter">{selectedStageLabel} · {visibleAttention.length} 批待处理</p>}
          {visibleAttention.length ? (
            <ul className="work-dashboard-issues">
              {visibleAttention.map((item, index) => (
                <li key={`${item.stage}-${item.subject}-${index}`}>
                  <span className={`work-dashboard-issue-status urgency-${item.urgency}`}>{item.label}</span>
                  <strong>{item.subject}</strong>
                  <p>{item.detail}</p>
                </li>
              ))}
            </ul>
          ) : <p className="work-dashboard-empty">暂无待处理事项。</p>}
        </div>
      </section>

      <section className="work-dashboard-panel work-dashboard-trend" aria-labelledby="work-dashboard-trend-title">
        <header className="work-dashboard-panel-heading">
          <h2 id="work-dashboard-trend-title">近 7 天流转</h2>
          <div className="work-dashboard-legend"><span>新增</span><span>完成</span></div>
        </header>
        <div className="work-dashboard-chart" role="group" aria-label="每日新增和完成批次">
          {trend.map(day => (
            <button className="work-dashboard-day" key={day.date} type="button" aria-pressed={day.date === selectedDay}
              aria-label={`${day.date} 新增 ${day.added} 批，完成 ${day.finished} 批，未完成 ${day.pending} 批`}
              onClick={() => setSelectedDay(day.date)}>
              <span className="work-dashboard-bars" aria-hidden="true">
                <span style={{ height: `${(day.added / chartMax) * 100}%` }} />
                <span style={{ height: `${(day.finished / chartMax) * 100}%` }} />
              </span>
              <span>{day.date}</span>
            </button>
          ))}
        </div>
        <p className="work-dashboard-trend-summary" aria-live="polite">
          <strong>{selectedTrend.date}</strong><span>新增 <b>{selectedTrend.added}</b> 批</span><span>完成 <b>{selectedTrend.finished}</b> 批</span>
          <span>{selectedDay === today.date ? '当前未完成' : '日末未完成'} <b>{selectedTrend.pending}</b> 批</span>
        </p>
      </section>
    </div>
  )
}

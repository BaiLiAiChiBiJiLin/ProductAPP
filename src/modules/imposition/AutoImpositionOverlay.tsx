import { useEffect } from 'react'
import { Button } from 'antd'
import { Bell, CheckCircle2, AlertTriangle, Info, X, XCircle } from 'lucide-react'
import {
  dismissAutoImpositionNotification,
  dismissPendingAlert,
  resolvePendingAlert,
  useAutoImpositionState,
} from './autoImpositionStore'
import './impositionTasks.css'

type Props = {
  onOpenTasks: () => void
  onOpenTaskDetail: (taskId: string) => void
}

const AUTO_DISMISS_MS = 8_000

export default function AutoImpositionOverlay({ onOpenTasks, onOpenTaskDetail }: Props) {
  const { pendingAlert, notifications, tasks } = useAutoImpositionState()

  useEffect(() => {
    const timers = notifications
      .filter(item => item.kind === 'info' || item.kind === 'success')
      .map(item => {
        const remaining = Math.max(500, AUTO_DISMISS_MS - (Date.now() - item.createdAt))
        return window.setTimeout(() => dismissAutoImpositionNotification(item.id), remaining)
      })
    return () => { timers.forEach(timer => window.clearTimeout(timer)) }
  }, [notifications])

  const showPendingCard = Boolean(pendingAlert && !pendingAlert.dismissed && pendingAlert.jobs.length > 0)
  if (!showPendingCard && !notifications.length) return null

  const pendingImageCount = pendingAlert?.jobs.reduce((sum, job) => sum + (job.imageCount || 0), 0) ?? 0
  const pendingCustomers = [...new Set((pendingAlert?.jobs ?? []).map(job => job.customerName || '未填写客户'))]

  return (
    <div className="auto-imposition-overlay" aria-live="polite">
      {showPendingCard && pendingAlert && (
        <section className="auto-imposition-card is-alert" role="dialog" aria-label="新增待拼版订单提醒">
          <div className="auto-imposition-card-header">
            <div className="auto-imposition-card-title">
              <Bell size={16} color="#2563eb" />
              <span>{pendingAlert.jobs[0]?.poolName} · 新增 {pendingAlert.jobs.length} 个订单</span>
            </div>
            <button
              type="button"
              className="auto-imposition-card-close"
              aria-label="稍后处理"
              onClick={dismissPendingAlert}
            >
              <X size={15} />
            </button>
          </div>
          <div className="auto-imposition-card-body">
            <div>
              共 {pendingImageCount} 张图片
              {pendingCustomers.length > 0 && ` · ${pendingCustomers.slice(0, 3).join('、')}${pendingCustomers.length > 3 ? ' 等' : ''}`}
            </div>
            <div className="auto-imposition-card-meta">
              {pendingAlert.targetRunningQueueNumber
                ? `当前队列 #${pendingAlert.targetRunningQueueNumber} 正在智能拼版中，请选择处理方式：`
                : '当前无正在进行的任务，可直接开启新队列拼版。'}
            </div>
          </div>
          <div className="auto-imposition-card-actions">
            <Button type="link" size="small" onClick={onOpenTasks}>拼版任务</Button>
            <Button size="small" onClick={dismissPendingAlert}>稍后处理</Button>
            {pendingAlert.targetRunningTaskId ? (
              <>
                <Button danger size="small" onClick={() => resolvePendingAlert('restart')}>重新开始</Button>
                <Button size="small" onClick={() => resolvePendingAlert('continue')}>继续排队</Button>
                <Button type="primary" size="small" onClick={() => resolvePendingAlert('append')}>
                  追加到 #{pendingAlert.targetRunningQueueNumber}
                </Button>
              </>
            ) : (
              <Button type="primary" size="small" onClick={() => resolvePendingAlert('start')}>立即智能拼版</Button>
            )}
          </div>
        </section>
      )}

      {notifications.map(item => {
        const linkedTask = item.taskId ? tasks.find(task => task.id === item.taskId) : undefined
        const Icon = item.kind === 'success' ? CheckCircle2
          : item.kind === 'error' ? XCircle
            : item.kind === 'warning' ? AlertTriangle
              : Info
        const iconColor = item.kind === 'success' ? '#16a34a'
          : item.kind === 'error' ? '#dc2626'
            : item.kind === 'warning' ? '#d97706'
              : '#2563eb'
        return (
          <section key={item.id} className={`auto-imposition-card is-${item.kind}`} role="status">
            <div className="auto-imposition-card-header">
              <div className="auto-imposition-card-title">
                <Icon size={16} color={iconColor} />
                <span>{item.title}</span>
              </div>
              <button
                type="button"
                className="auto-imposition-card-close"
                aria-label="关闭通知"
                onClick={() => dismissAutoImpositionNotification(item.id)}
              >
                <X size={15} />
              </button>
            </div>
            <div className="auto-imposition-card-body">{item.detail}</div>
            <div className="auto-imposition-card-actions">
              {linkedTask?.stage === 'completed' ? (
                <Button
                  type="primary"
                  size="small"
                  onClick={() => {
                    dismissAutoImpositionNotification(item.id)
                    onOpenTaskDetail(linkedTask.id)
                  }}
                >
                  查看拼版详情
                </Button>
              ) : (
                <Button
                  type="link"
                  size="small"
                  onClick={() => {
                    dismissAutoImpositionNotification(item.id)
                    onOpenTasks()
                  }}
                >
                  查看拼版任务
                </Button>
              )}
            </div>
          </section>
        )
      })}
    </div>
  )
}

import { useEffect, useState } from 'react'
import { Alert, Button, InputNumber, Modal, Pagination, Popconfirm, Space, Switch, Table, Tag, Tooltip } from 'antd'
import { ArrowLeft, RefreshCw, RotateCcw, Eye, Ban, AlertCircle, Users, HelpCircle } from 'lucide-react'
import ModulePage from '../../components/ModulePage'
import { getImpositionQuantity } from './impositionRecords'
import { MAX_APPEND_THRESHOLD_PERCENT, MIN_APPEND_THRESHOLD_PERCENT } from './autoImpositionAppend'
import {
  cancelAutoImpositionTask,
  formatDurationMs,
  loadAutoImpositionTaskDetail,
  refreshImpositionTasksPage,
  resolvePendingAlert,
  retryAutoImpositionTask,
  setAppendUtilizationThresholdPercent,
  setAutoImpositionEnabled,
  syncAutoImpositionOrders,
  useAutoImpositionState,
  type AutoImpositionTask,
} from './autoImpositionStore'
import './impositionTasks.css'

type Props = {
  onBack: () => void
  onViewDetail: (taskId: string) => void
}

type TaskCustomerRow = {
  key: string
  customerName: string
  orderCount: number
  baseImageCount: number
  totalQuantity?: number
  files: string[]
  latestSubmittedAt: string
}

function formatDateTime(iso?: string): string {
  if (!iso) return '-'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '-'
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function formatShortTimeRange(startedAt?: string, finishedAt?: string): string {
  if (!startedAt) return '-'
  const start = new Date(startedAt)
  if (Number.isNaN(start.getTime())) return '-'
  const pad = (value: number) => String(value).padStart(2, '0')
  const startDate = `${pad(start.getMonth() + 1)}-${pad(start.getDate())}`
  const startClock = `${pad(start.getHours())}:${pad(start.getMinutes())}:${pad(start.getSeconds())}`
  if (!finishedAt) return `${startDate} ${startClock}`
  const end = new Date(finishedAt)
  if (Number.isNaN(end.getTime())) return `${startDate} ${startClock}`
  const endClock = `${pad(end.getHours())}:${pad(end.getMinutes())}:${pad(end.getSeconds())}`
  return `${startDate} ${startClock.slice(0, 5)}~${endClock.slice(0, 5)}`
}

function taskDurationLabel(task: AutoImpositionTask, nowMs: number): string {
  if (task.durationMs != null && task.finishedAt) {
    return formatDurationMs(task.durationMs)
  }
  if (!task.startedAt) return '-'
  const start = new Date(task.startedAt).getTime()
  if (Number.isNaN(start)) return '-'
  const end = task.finishedAt ? new Date(task.finishedAt).getTime() : nowMs
  if (Number.isNaN(end)) return '-'
  return formatDurationMs(Math.max(0, end - start))
}

function buildTaskCustomerRows(task: AutoImpositionTask): TaskCustomerRow[] {
  const byName = new Map<string, TaskCustomerRow>()
  for (const job of task.jobs) {
    const customerName = (job.customerName || '').trim() || '未填写客户'
    const record = task.records[job.id]
    const baseImageCount = record ? record.images.length : (job.imageCount || 0)
    const quantity = record ? record.images.reduce((sum, img) => sum + getImpositionQuantity(img), 0) : undefined
    const fileName = (job.output || '').split(/[\\/]/).pop() || job.id
    const existing = byName.get(customerName)
    if (existing) {
      existing.orderCount += 1
      existing.baseImageCount += baseImageCount
      if (quantity !== undefined) existing.totalQuantity = (existing.totalQuantity ?? 0) + quantity
      if (fileName && !existing.files.includes(fileName)) existing.files.push(fileName)
      if (new Date(job.submittedAt).getTime() > new Date(existing.latestSubmittedAt).getTime()) {
        existing.latestSubmittedAt = job.submittedAt
      }
    } else {
      byName.set(customerName, {
        key: customerName,
        customerName,
        orderCount: 1,
        baseImageCount,
        totalQuantity: quantity,
        files: fileName ? [fileName] : [],
        latestSubmittedAt: job.submittedAt,
      })
    }
  }
  return [...byName.values()]
}

function renderStageTag(task: AutoImpositionTask) {
  switch (task.stage) {
    case 'queued':
      return (
        <Space size={4} wrap>
          <Tag color="default">排队中</Tag>
          {task.mode === 'append' && task.sourceQueueNumber && (
            <Tag color="geekblue">等待追加 #{task.sourceQueueNumber}</Tag>
          )}
        </Space>
      )
    case 'running':
      return <Tag color="processing">进行中</Tag>
    case 'completed':
      return <Tag color="success">已完成</Tag>
    case 'cancelled':
      return <Tag color="warning">已取消</Tag>
    case 'failed':
      return <Tag color="error">已失败</Tag>
  }
}

export default function ImpositionTasksPage({ onBack, onViewDetail }: Props) {
  const { tasks, pagination, loadingTasks, storageError, sharedMode, autoEnabled, appendThresholdPercent, pendingAlert } = useAutoImpositionState()
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [syncing, setSyncing] = useState(false)
  const [openingTaskId, setOpeningTaskId] = useState<string>()
  const [detailLoadError, setDetailLoadError] = useState('')
  const [errorModalTask, setErrorModalTask] = useState<AutoImpositionTask>()
  const [customerModalTask, setCustomerModalTask] = useState<AutoImpositionTask>()

  const hasRunning = tasks.some(task => task.stage === 'running')
  useEffect(() => {
    if (!hasRunning) return
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [hasRunning])

  useEffect(() => {
    void refreshImpositionTasksPage(pagination.page, pagination.pageSize)
  }, [])

  const orderedTasks = tasks.filter(task => !task.offPage).sort((left, right) => right.queueNumber - left.queueNumber)
  const isDbPaged = orderedTasks.some(task => task.dbId != null)
  const maxPage = Math.max(1, Math.ceil(pagination.total / pagination.pageSize))
  const currentPage = Math.min(pagination.page, maxPage)
  const displayTasks = isDbPaged
    ? orderedTasks
    : orderedTasks.slice((currentPage - 1) * pagination.pageSize, currentPage * pagination.pageSize)
  const pendingImageCount = pendingAlert?.jobs.reduce((sum, job) => sum + (job.imageCount || 0), 0) ?? 0
  const customerModalRows = customerModalTask ? buildTaskCustomerRows(customerModalTask) : []

  const handleManualSync = async () => {
    setSyncing(true)
    setDetailLoadError('')
    try {
      await syncAutoImpositionOrders({ immediate: true })
    } finally {
      setSyncing(false)
    }
  }

  const handleOpenDetail = async (task: AutoImpositionTask) => {
    if (openingTaskId) return
    setOpeningTaskId(task.id)
    setDetailLoadError('')
    try {
      const loaded = await loadAutoImpositionTaskDetail(task.id)
      onViewDetail(loaded.id)
    } catch (reason) {
      setDetailLoadError(`加载拼版详情失败：${reason instanceof Error ? reason.message : String(reason)}`)
    } finally {
      setOpeningTaskId(undefined)
    }
  }

  return (
    <ModulePage
      className="imposition-page"
      title="拼版任务"
      description={
        sharedMode && !autoEnabled
          ? '本机正在查看共享任务。开启「本机自动拼版」后，将按拼版池优先级逐池排队。'
          : '按拼版池优先级逐池排队，每个池单独计算。待分类图片留在拼版池页面。'
      }
      actions={
        <div className="imposition-list-actions">
          <Button type="primary" className="imposition-back-button" icon={<ArrowLeft size={16} />} onClick={onBack}>返回待拼版</Button>
          <Button icon={<RefreshCw size={15} />} loading={syncing} onClick={() => void handleManualSync()}>{autoEnabled ? '刷新 / 检查拼版池' : '刷新任务'}</Button>
        </div>
      }
      toolbar={
        <>
          <h2>任务设置</h2>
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
              title="追加新订单时，系统会自动保留所有重复主版（需生产 > 1 块）；对于独立单板（需生产 1 块），若单板排版利用率低于此阈值，则拆出该板图片与新订单合并重拼；达到或高于此阈值的满板将锁定保留。异形立牌物理满载通常在 60%~74%，建议设为 60%。"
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
        </>
      }
      notice={
        (storageError || detailLoadError || pendingAlert) && (
          <Space direction="vertical" size={8} style={{ width: '100%' }}>
            {(storageError || detailLoadError) && (
              <Alert type="error" message={detailLoadError || storageError} showIcon closable onClose={() => setDetailLoadError('')} />
            )}
            {pendingAlert && (
              <div className="imposition-tasks-banner" role="region" aria-label="待处理新订单提示">
                <div className="imposition-tasks-banner-text">
                  <strong>
                    {pendingAlert.jobs[0]?.poolName} 新增 {pendingAlert.jobs.length} 个订单（共 {pendingImageCount} 张图片）
                  </strong>
                  <span>
                    {pendingAlert.targetRunningQueueNumber
                      ? `当前队列 #${pendingAlert.targetRunningQueueNumber} 正在拼版中，请选择处理方式：`
                      : '当前无正在进行的任务，可以直接开始智能拼版。'}
                  </span>
                </div>
                <div className="imposition-tasks-banner-actions">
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
              </div>
            )}
          </Space>
        )
      }
      footer={
        <>
          <span>
            共 {pagination.total} 条任务 · 进行中 {pagination.runningCount} · 排队中 {pagination.queuedCount} · 已完成 {pagination.completedCount}
          </span>
          <Pagination
            current={currentPage}
            pageSize={pagination.pageSize}
            total={pagination.total}
            disabled={loadingTasks}
            showSizeChanger
            pageSizeOptions={[20, 50, 100]}
            showQuickJumper
            onChange={(page, pageSize) => {
              const targetPage = pageSize === pagination.pageSize ? page : 1
              void refreshImpositionTasksPage(targetPage, pageSize)
            }}
          />
        </>
      }
    >
      <div className="module-page-table imposition-table">
        <Table<AutoImpositionTask>
          rowKey="id"
          dataSource={displayTasks}
          loading={loadingTasks && !displayTasks.length}
          pagination={false}
          scroll={{ x: 1020 }}
          locale={{ emptyText: autoEnabled ? '暂无拼版任务，图片归池后将自动排队' : '暂无拼版任务（本机未开启自动拼版）' }}
          columns={[
            {
              title: '队列',
              dataIndex: 'queueNumber',
              width: 105,
              render: (value: number, task) => (
                <div className="imposition-task-queue-cell">
                  <span className="imposition-task-queue-num">#{value}</span>
                  {task.mode === 'append' && task.sourceQueueNumber && (
                    <Tag color="blue">追加自 #{task.sourceQueueNumber}</Tag>
                  )}
                  {task.mode === 'restart' && <Tag color="purple">重新开始</Tag>}
                  {task.appendedByQueueNumber && (
                    <Tag color="default">已被 #{task.appendedByQueueNumber} 追加</Tag>
                  )}
                </div>
              ),
            },
            {
              title: '拼版池',
              width: 135,
              ellipsis: true,
              render: (_, task) => task.jobs[0]?.poolName || '历史任务',
            },
            {
              title: '阶段',
              dataIndex: 'stage',
              width: 90,
              render: (_, task) => renderStageTag(task),
            },
            {
              title: '客户信息',
              key: 'customers',
              width: 155,
              render: (_, task) => {
                const customers = buildTaskCustomerRows(task)
                if (!customers.length) return '-'
                const names = customers.map(item => item.customerName).join('、')
                return (
                  <Tooltip title="点击查看完整客户列表">
                    <button
                      type="button"
                      className="imposition-task-customers"
                      aria-label={`查看任务 #${task.queueNumber} 的客户列表`}
                      onClick={() => setCustomerModalTask(task)}
                    >
                      <span className="imposition-task-customer-trigger">
                        <Users size={13} />
                        {customers.length} 位客户
                      </span>
                      <span className="imposition-task-customer-names">{names}</span>
                    </button>
                  </Tooltip>
                )
              },
            },
            {
              title: '总图片数',
              key: 'counts',
              width: 155,
              render: (_, task) => (
                <span className="imposition-task-counts">
                  {task.totalQuantityCount != null
                    ? `${task.jobs.length} 单 · ${task.baseImageCount} 图 / ${task.totalQuantityCount} 件`
                    : `${task.jobs.length} 单 · ${task.baseImageCount} 图`}
                </span>
              ),
            },
            {
              title: '拼版结果',
              key: 'result',
              render: (_, task) => {
                if (task.stage === 'running') {
                  const percent = task.progress?.percent ?? 10
                  return (
                    <div className="imposition-task-progress">
                      <div className="imposition-task-progress-bar">
                        <div className="imposition-task-progress-fill" style={{ width: `${percent}%` }} />
                      </div>
                      <span className="imposition-task-progress-detail" title={task.progress?.detail}>
                        {percent}% · {task.progress?.detail || (task.ownerUser ? `${task.ownerUser} 正在拼版…` : '正在拼版…')}
                      </span>
                    </div>
                  )
                }
                const sheets = task.plan?.sheetsUsed ?? task.sheetsUsed
                const cuts = task.plan?.cuttingLines ?? task.cuttingLines
                if (task.stage === 'completed' && sheets != null) {
                  return (
                    <div>
                      <strong>{sheets} 板 · {cuts ?? 0} 套切割线</strong>
                      {task.notice && (
                        <Tooltip title={task.notice}>
                          <span className="imposition-task-result-note">{task.notice}</span>
                        </Tooltip>
                      )}
                    </div>
                  )
                }
                if (task.stage === 'failed') {
                  return (
                    <Tooltip title={task.error}>
                      <span className="imposition-task-error-text">{task.error || '计算失败'}</span>
                    </Tooltip>
                  )
                }
                if (task.notice) {
                  return <span className="imposition-task-result-note">{task.notice}</span>
                }
                return '-'
              },
            },
            {
              title: '耗时 / 时间',
              key: 'timing',
              width: 145,
              render: (_, task) => {
                const duration = taskDurationLabel(task, nowMs)
                const range = formatShortTimeRange(task.startedAt, task.finishedAt)
                const tooltipText = `开始：${formatDateTime(task.startedAt)}\n结束：${formatDateTime(task.finishedAt)}\n耗时：${duration}${task.ownerUser ? `\n执行人：${task.ownerUser}` : ''}`
                return (
                  <Tooltip title={<span style={{ whiteSpace: 'pre-line' }}>{tooltipText}</span>}>
                    <div className="imposition-task-time">
                      <span className="imposition-task-duration">{duration}</span>
                      <span className="imposition-task-time-range">{range}</span>
                    </div>
                  </Tooltip>
                )
              },
            },
            {
              title: '操作',
              key: 'actions',
              width: 205,
              fixed: 'right',
              render: (_, task) => (
                <div className="imposition-task-actions">
                  {task.stage === 'completed' ? (
                    <Button
                      type="link"
                      size="small"
                      icon={<Eye size={14} />}
                      loading={openingTaskId === task.id}
                      disabled={Boolean(openingTaskId) && openingTaskId !== task.id}
                      onClick={() => void handleOpenDetail(task)}
                    >
                      查看拼版详情
                    </Button>
                  ) : (
                    <Button type="link" size="small" icon={<Eye size={14} />} disabled>
                      查看拼版详情
                    </Button>
                  )}
                  {(task.stage === 'running' || task.stage === 'queued') && (
                    <Popconfirm
                      title={`取消拼版任务 #${task.queueNumber}？`}
                      description="取消后会释放本任务的图片。开启自动拼版时，仍在池内的图片可再次入队。"
                      okText="确认取消"
                      cancelText="继续"
                      okButtonProps={{ danger: true }}
                      onConfirm={() => cancelAutoImpositionTask(task.id)}
                    >
                      <Button type="link" danger size="small" icon={<Ban size={14} />}>取消</Button>
                    </Popconfirm>
                  )}
                  {task.stage === 'failed' && (
                    <>
                      {task.jobs[0]?.poolId && (
                        <Button type="link" size="small" icon={<RotateCcw size={14} />} onClick={() => retryAutoImpositionTask(task.id)}>
                          重试
                        </Button>
                      )}
                      <Button type="link" size="small" icon={<AlertCircle size={14} />} onClick={() => setErrorModalTask(task)}>
                        原因
                      </Button>
                    </>
                  )}
                </div>
              ),
            },
          ]}
        />
      </div>

      <Modal
        open={Boolean(customerModalTask)}
        title={customerModalTask ? `拼版任务 #${customerModalTask.queueNumber} · 客户列表（共 ${customerModalRows.length} 位客户 / ${customerModalTask.jobs.length} 个订单）` : '客户列表'}
        onCancel={() => setCustomerModalTask(undefined)}
        width={680}
        footer={<Button onClick={() => setCustomerModalTask(undefined)}>关闭</Button>}
      >
        <Table<TaskCustomerRow>
          rowKey="key"
          size="small"
          dataSource={customerModalRows}
          pagination={customerModalRows.length > 10 ? { pageSize: 10 } : false}
          columns={[
            { title: '客户名称', dataIndex: 'customerName', width: 150, render: value => <strong>{value}</strong> },
            { title: '订单数', dataIndex: 'orderCount', width: 80, render: value => `${value} 单` },
            {
              title: '图片统计',
              key: 'images',
              width: 130,
              render: (_, row) => row.totalQuantity != null
                ? `${row.baseImageCount} 图 / ${row.totalQuantity} 件`
                : `${row.baseImageCount} 图`,
            },
            {
              title: '导出文件',
              dataIndex: 'files',
              render: (files: string[]) => (
                <Tooltip title={files.join('、')}>
                  <span style={{ display: 'inline-block', maxWidth: 180, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {files.join('、') || '-'}
                  </span>
                </Tooltip>
              ),
            },
            { title: '转入时间', dataIndex: 'latestSubmittedAt', width: 145, render: (value: string) => formatDateTime(value) },
          ]}
        />
      </Modal>

      <Modal
        open={Boolean(errorModalTask)}
        title={errorModalTask ? `拼版任务 #${errorModalTask.queueNumber} 失败原因` : '失败原因'}
        onCancel={() => setErrorModalTask(undefined)}
        footer={[
          <Button key="close" onClick={() => setErrorModalTask(undefined)}>关闭</Button>,
          errorModalTask && (
            <Button
              key="retry"
              type="primary"
              onClick={() => {
                retryAutoImpositionTask(errorModalTask.id)
                setErrorModalTask(undefined)
              }}
            >
              重新排队计算
            </Button>
          ),
        ]}
      >
        <p style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{errorModalTask?.error || '未知错误'}</p>
      </Modal>
    </ModulePage>
  )
}

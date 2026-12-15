import { useEffect, useState } from 'react'
import { Alert, Button, Modal, Select } from 'antd'
import { invoke } from '../../services/backend'
import { formatCloudAuthError } from '../../services/cloudAuth'
import { dashboardRoleLabels, parseDashboardRole, type DashboardRole } from './dashboardRoles'

type User = { id: string; name: string; dashboardRole: DashboardRole | null }
const roleOptions = [
  { value: '', label: '未分配' },
  ...Object.entries(dashboardRoleLabels).map(([value, label]) => ({ value, label })),
]

export default function DashboardRolesModal({ onClose }: { onClose: () => void }) {
  const [users, setUsers] = useState<User[]>()
  const [revision, setRevision] = useState(0)
  const [userId, setUserId] = useState<string>()
  const [role, setRole] = useState<DashboardRole | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState('')
  const selectedUser = users?.find(user => user.id === userId)

  useEffect(() => {
    let cancelled = false
    void invoke<User[]>('list_dashboard_users').then(result => {
      if (!cancelled) setUsers(result)
    }).catch(failure => {
      if (!cancelled) setError(formatCloudAuthError(failure))
    })
    return () => { cancelled = true }
  }, [revision])

  async function save() {
    if (!users || !selectedUser || saving || selectedUser.dashboardRole === role) return
    setSaving(true)
    setError('')
    setSaved('')
    try {
      await invoke('save_dashboard_user_role', { id: selectedUser.id, dashboardRole: role })
      setUsers(users.map(user => user.id === selectedUser.id ? { ...user, dashboardRole: role } : user))
      setSaved(`${selectedUser.name}的看板岗位已更新`)
    } catch (failure) {
      setError(formatCloudAuthError(failure))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal open title="分配看板岗位" okText="保存" cancelText="关闭"
      onCancel={() => { if (!saving) onClose() }} onOk={() => void save()}
      confirmLoading={saving} closable={!saving} maskClosable={!saving} keyboard={!saving}
      okButtonProps={{ disabled: !selectedUser || selectedUser.dashboardRole === role }}
    >
      <div className="work-dashboard-role-form">
        <p>员工点看板上的「刷新」即可看到新的岗位看板。</p>
        {error && <Alert type="error" showIcon message={error} action={!users ? (
          <Button size="small" onClick={() => { setError(''); setRevision(current => current + 1) }}>重试</Button>
        ) : undefined} />}
        {saved && <Alert type="success" showIcon message={saved} />}
        <label htmlFor="dashboard-role-user">员工</label>
        <Select id="dashboard-role-user" showSearch optionFilterProp="label" value={userId}
          loading={!users && !error} disabled={saving || !users?.length}
          placeholder={users?.length === 0 ? '暂无已登记的普通用户' : '请选择员工'}
          options={users?.map(user => ({ value: user.id, label: user.name }))}
          onChange={id => {
            setUserId(id)
            setRole(users?.find(user => user.id === id)?.dashboardRole ?? null)
            setSaved('')
            setError('')
          }} />
        <label htmlFor="dashboard-role-selection">岗位</label>
        <Select id="dashboard-role-selection" value={role ?? ''} options={roleOptions}
          disabled={!selectedUser || saving} onChange={value => { setRole(parseDashboardRole(value) ?? null); setSaved('') }} />
      </div>
    </Modal>
  )
}

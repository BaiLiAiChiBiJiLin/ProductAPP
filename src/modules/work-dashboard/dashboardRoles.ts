export const dashboardRoleLabels = {
  'image-edit': '订单图片编辑',
  schematic: '示意图',
  imposition: '拼版',
  cutting: '切割',
} as const

export type DashboardRole = keyof typeof dashboardRoleLabels

export function parseDashboardRole(value: unknown): DashboardRole | undefined {
  return typeof value === 'string' && Object.hasOwn(dashboardRoleLabels, value)
    ? value as DashboardRole
    : undefined
}

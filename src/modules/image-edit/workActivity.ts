export type ImageEditWorkItem = {
  fileName: string
  importedAt: number
  error?: string
}

type DayActivity = { imported: number; handedOff: number }
const logPrefix = 'printflow-image-edit-activity:'

function dateKey(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

function readLog(scope: string): Record<string, DayActivity> {
  try {
    return JSON.parse(localStorage.getItem(logPrefix + scope) ?? '{}') ?? {}
  } catch {
    return {}
  }
}

function lastSevenDays(now: Date) {
  return Array.from({ length: 7 }, (_, index) => (
    dateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6 + index))
  ))
}

export function recordImageEditActivity(scope: string | undefined, kind: keyof DayActivity, at: number) {
  if (!scope) return
  const now = new Date(at)
  const date = dateKey(now)
  const log = readLog(scope)
  const recent = Object.fromEntries(lastSevenDays(now).filter(day => log[day]).map(day => [day, log[day]]))
  const activity = recent[date] ?? { imported: 0, handedOff: 0 }
  recent[date] = { ...activity, [kind]: activity[kind] + 1 }
  try {
    localStorage.setItem(logPrefix + scope, JSON.stringify(recent))
  } catch {
    // Statistics must not interrupt an import or a handoff.
  }
}

export function getImageEditActivity(scope: string, now: Date) {
  const log = readLog(scope)
  return lastSevenDays(now).map(day => ({
    date: day.slice(5).replace('-', '/'),
    added: log[day]?.imported ?? 0,
    finished: log[day]?.handedOff ?? 0,
  }))
}

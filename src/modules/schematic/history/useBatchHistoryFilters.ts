import { useCallback, useEffect, useRef, useState } from 'react'
import type { Dayjs } from 'dayjs'
import type { BatchListQuery } from '../services/batchHistoryService'

export function useBatchHistoryFilters(enabled: boolean) {
  const [query, setQuery] = useState<BatchListQuery>({ page: 1, pageSize: 12 })
  const [name, setName] = useState('')
  const [savedDate, setSavedDate] = useState<Dayjs | null>(null)
  const [ownerName, setOwnerName] = useState<string | undefined>(undefined)
  const [composing, setComposing] = useState(false)
  const composingRef = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cancelPending = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current)
    timer.current = null
  }, [])
  const apply = useCallback((nextName: string, nextDate: Dayjs | null, nextOwner?: string) => {
    const filters = {
      search: nextName.trim() || undefined,
      dateFrom: nextDate?.startOf('day').toISOString(),
      dateTo: nextDate?.add(1, 'day').startOf('day').toISOString(),
      ownerName: nextOwner?.trim() || undefined,
    }
    // Enter and date selection can flush a pending debounce. Identical filters
    // must not query twice or reset the page the user subsequently navigates to.
    setQuery(current => current.search === filters.search && current.dateFrom === filters.dateFrom && current.dateTo === filters.dateTo && current.ownerName === filters.ownerName
      ? current : { page: 1, pageSize: current.pageSize, ...filters })
  }, [])

  useEffect(() => {
    cancelPending()
    if (!enabled || composing) return
    timer.current = setTimeout(() => { timer.current = null; apply(name, savedDate, ownerName) }, 400)
    return cancelPending
  }, [name, savedDate, ownerName, composing, enabled, apply, cancelPending])

  const searchNow = () => {
    if (!enabled || composingRef.current) return
    cancelPending()
    apply(name, savedDate, ownerName)
  }
  const changeDate = (date: Dayjs | null) => {
    cancelPending()
    setSavedDate(date)
    if (enabled && !composingRef.current) apply(name, date, ownerName)
  }
  const changeOwner = (nextOwner?: string) => {
    cancelPending()
    setOwnerName(nextOwner)
    if (enabled && !composingRef.current) apply(name, savedDate, nextOwner)
  }
  const clear = () => {
    cancelPending()
    composingRef.current = false
    setComposing(false)
    setName('')
    setSavedDate(null)
    setOwnerName(undefined)
    setQuery(current => ({ page: 1, pageSize: current.pageSize }))
  }

  return {
    query, setQuery, name, setName, savedDate, changeDate, ownerName, changeOwner, searchNow, clear,
    compositionStart: () => { cancelPending(); composingRef.current = true; setComposing(true) },
    compositionEnd: (value: string) => { composingRef.current = false; setName(value); setComposing(false) },
  }
}

import { storageMode } from '../../services/backend'
import { getPoolPath, loadConfiguredPools, orderPoolsChildrenFirst } from './impositionPoolStore'
import { impositionImageId, loadImpositionJob, type ImpositionJob, type ImpositionRecord } from './impositionRecords'

export function taskPoolId(jobs: ImpositionJob[]): string | undefined {
  const id = jobs[0]?.poolId
  return id && jobs.every(job => job.poolId === id && job.poolImageIds?.length) ? id : undefined
}

export function claimJobs(claims: Set<string>, jobs: ImpositionJob[]) {
  for (const job of jobs) {
    if (!job.poolImageIds) claims.add(job.id)
    else for (const imageId of job.poolImageIds) claims.add(impositionImageId(job.id, imageId))
  }
}

export function unclaimedJobs(jobs: ImpositionJob[], claims: Set<string>) {
  return jobs.flatMap(job => {
    if (claims.has(job.id)) return []
    const poolImageIds = job.poolImageIds?.filter(id => !claims.has(impositionImageId(job.id, id)))
    return poolImageIds?.length ? [{ ...job, poolImageIds, imageCount: poolImageIds.length }] : []
  })
}

/** Pool references are the sole source of candidates. Read each referenced order once. */
export async function loadAutoPoolBatches(claims: Set<string>): Promise<ImpositionJob[][]> {
  const rawPools = await loadConfiguredPools((await storageMode()).shared)
  const pools = orderPoolsChildrenFirst(rawPools)
  const groups = pools.map(pool => {
    const byJob = new Map<string, string[]>()
    for (const key of pool.imageKeys) {
      const separator = key.indexOf('::')
      if (separator <= 0 || claims.has(key)) continue
      const jobId = key.slice(0, separator)
      if (claims.has(jobId)) continue
      const ids = byJob.get(jobId) ?? []
      ids.push(key.slice(separator + 2))
      byJob.set(jobId, ids)
    }
    return { pool, byJob }
  })
  const records = new Map<string, ImpositionRecord>()
  const ids = new Set(groups.flatMap(group => [...group.byJob.keys()])).values()
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (const id of ids) {
      // Deleted or returned jobs can leave historical references in the pool.
      const record = await loadImpositionJob(id).catch(() => undefined)
      if (record?.status === 'pending') records.set(id, record)
    }
  }))
  const batches: ImpositionJob[][] = []
  for (const { pool, byJob } of groups) {
    const jobs: ImpositionJob[] = []
    for (const [id, imageIds] of byJob) {
      const record = records.get(id)
      if (!record) continue
      const { images, ...summary } = record
      const selected = new Set(imageIds)
      const poolImageIds = images.filter(image => selected.has(image.id)).map(image => image.id)
      const displayPoolName = pool.parentId
        ? getPoolPath(rawPools, pool.id).map(item => item.name).join(' / ')
        : pool.name
      if (poolImageIds.length) jobs.push({
        ...summary, poolId: pool.id, poolName: displayPoolName, poolImageIds,
        sourceImageCount: images.length, imageCount: poolImageIds.length,
      })
    }
    if (jobs.length) batches.push(jobs)
  }
  return batches
}

import type { NestRequest, NestResult } from './impositionRecords'
import type { PackingObjective, PackingPlan } from './packingAlgorithms'

export const PACKING_STRATEGIES: Array<{ value: PackingObjective; label: string }> = [
  { value: 'least-cutting', label: '切割方案优先' },
  { value: 'least-material', label: '节省板材' },
  { value: 'combined', label: '综合最少' },
]
export type PackingChoice = {
  objective: PackingObjective
  status: 'waiting' | 'running' | 'ready' | 'failed'
  sheetsUsed?: number
  cuttingLines?: number
  unplacedCount?: number
  error?: string
}

/** Await each solver process before starting another. Keep only coordinates;
 * expanded canvas pages and geometry are temporary while comparing metrics. */
type ComparisonOptions<Result> = {
  summarize: (result: Result) => Pick<PackingPlan, 'sheetsUsed' | 'cuttingLines' | 'unplacedCount'>
  active: () => boolean
  onStart: (objective: PackingObjective, index: number) => void
  onResult: (choice: PackingChoice, result?: Result) => void
}

export function comparePackingStrategies(request: NestRequest, options: ComparisonOptions<NestResult> & {
  solve: (request: NestRequest) => Promise<NestResult>
}) {
  return comparePackingObjectives({
    ...options,
    solve: async objective => request.items.length
      ? options.solve({ ...request, objective })
      : { placements: [], unplaced: [], sheetsUsed: 0, utilization: 0, algorithm: '所选图片均无有效轮廓' },
  })
}

export async function comparePackingObjectives<Result>(options: ComparisonOptions<Result> & {
  solve: (objective: PackingObjective) => Promise<Result>
}) {
  for (const [index, strategy] of PACKING_STRATEGIES.entries()) {
    if (!options.active()) return
    options.onStart(strategy.value, index)
    try {
      const result = await options.solve(strategy.value)
      if (!options.active()) return
      if (!result) throw new Error('拼版未返回结果')
      const summary = options.summarize(result)
      options.onResult({ objective: strategy.value, status: 'ready', ...summary }, result)
    } catch (reason) {
      if (!options.active()) return
      options.onResult({ objective: strategy.value, status: 'failed', error: reason instanceof Error ? reason.message : String(reason) })
    }
    // Allow the metrics to paint and temporary plan allocations to be released.
    await new Promise(resolve => setTimeout(resolve, 0))
  }
}

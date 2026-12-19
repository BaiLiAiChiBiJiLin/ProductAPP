import type { ComponentProps } from 'react'
import { useAutoImpositionState } from '../imposition/autoImpositionStore'
import { autoClassifySubmittedJob } from '../imposition/impositionPoolStore'
import SchematicReviewPage from './SchematicReviewPage'

type Props = Omit<ComponentProps<typeof SchematicReviewPage>, 'impositionTaskRevision' | 'onImpositionSubmitted'> & {
  onImpositionSubmitted?: () => void
}

export default function ImpositionConnectedReviewPage({ onImpositionSubmitted, ...props }: Props) {
  const { tasks } = useAutoImpositionState()
  const taskRevision = tasks.map(task => `${task.id}:${task.stage}`).join('|')

  return <SchematicReviewPage {...props} impositionTaskRevision={taskRevision} onImpositionSubmitted={jobId => {
    onImpositionSubmitted?.()
    void autoClassifySubmittedJob(jobId)
  }}/>
}

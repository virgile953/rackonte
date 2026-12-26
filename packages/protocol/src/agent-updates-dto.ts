export const AGENT_UPDATE_JOB_STATES = [
  'pending',
  'downloading',
  'verifying',
  'installing',
  'restarting',
  'awaiting_confirmation',
  'completed',
  'failed',
  'rolling_back',
  'rolled_back',
] as const
export type AgentUpdateJobState = (typeof AGENT_UPDATE_JOB_STATES)[number]

export type AgentUpdateOperation = 'update' | 'rollback'

export interface AgentUpdateJobDTO {
  id: string
  machineId: string
  machineName?: string | null
  releaseId: string
  version: string
  previousVersion: string | null
  operation: AgentUpdateOperation
  platform: 'windows'
  arch: 'amd64'
  checksum: string
  sizeBytes: number
  state: AgentUpdateJobState
  detail: string | null
  commandId: string | null
  requestedBy: string | null
  downloadExpiresAt: number
  confirmedAt: number | null
  createdAt: number
  updatedAt: number
  completedAt: number | null
}

export interface AgentUpdateTransitionDTO {
  id: number
  jobId: string
  state: AgentUpdateJobState
  detail: string | null
  at: number
}

export interface EnqueueAgentUpdateRequest {
  machineId: string
  operation: AgentUpdateOperation
  version?: string
  rollbackVersion?: string
}

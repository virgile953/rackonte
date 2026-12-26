import type {
  ConfigOrigin,
  MachineConfigurationPreviewDTO,
  MonitoringConfig,
  MonitoringConfigPatch,
  MonitoringValidationIssue,
} from '@monitoring/protocol'
import type { MachineRow, RevisionRow, StateRow } from './mappers.ts'

export interface ActorContext {
  id: string
  ip?: string | null
  type?: 'user' | 'system'
}

export interface MachineProposalInput {
  mode?: 'local' | 'managed'
  profileId?: string | null
  overrides?: MonitoringConfigPatch
  resetOverrides?: string[]
  rollbackToRevision?: number
  expectedVersion?: number
  previewFingerprint?: string
  reason?: string
}

export interface GlobalUpdateInput {
  settings?: MonitoringConfigPatch
  resetFields?: string[]
  expectedVersion: number
  previewFingerprint?: string
  reason?: string
}

export interface ProfileUpdateInput {
  name?: string
  description?: string
  settings?: MonitoringConfigPatch
  resetFields?: string[]
  expectedVersion?: number
  previewFingerprint?: string
  reason?: string
}

export interface MachinePlan {
  machine: MachineRow
  row: StateRow
  proposedMode: 'local' | 'managed'
  proposedProfileId: string | null
  proposedProfileName: string | null
  proposedOverrides: MonitoringConfigPatch
  proposedConfig: MonitoringConfig | null
  proposedDigest: string | null
  revisionNeeded: boolean
  newRevision: number | null
  metadataChanged: boolean
  willMutate: boolean
  validationIssues: MonitoringValidationIssue[]
  warnings: string[]
  preview: MachineConfigurationPreviewDTO
  fingerprint: string
  supports: boolean
  online: boolean
  rollbackTarget: RevisionRow | null
  source: string
  action: string
  reason: string | null
}

export interface LayerDraft {
  globalSettings: MonitoringConfigPatch
  profileDraft?: { profileId: string; settings: MonitoringConfigPatch } | null
}

export interface LayerPlan {
  beforeConfig: MonitoringConfig
  beforeOrigins: Record<string, ConfigOrigin>
  proposedConfig: MonitoringConfig
  proposedDigest: string
  proposedOrigins: Record<string, ConfigOrigin>
  unsupportedCollectors: string[]
}

export interface PlanMachineOptions {
  forceRevision?: boolean
  source?: string
  action?: string
  layerDraft?: LayerDraft
}

export interface PlanLayerOptions {
  source?: string
  action?: string
  reason?: string | null
}

export interface ApplyPlanOptions {
  source?: string
  action?: string
  reason?: string | null
  expectedVersion?: number
}

export interface BulkPreviewActionInput {
  machineIds: string[]
  action: import('@monitoring/protocol').BulkConfigurationAction
  reason?: string
}

export interface BulkApplyInput {
  machineIds: string[]
  action: import('@monitoring/protocol').BulkConfigurationAction
  previewFingerprint: string
  reason?: string
}

export interface BulkPlanEntry {
  machineId: string
  plan: MachinePlan | null
  status: 'changed' | 'unchanged' | 'skipped' | 'error'
  code?: string
  message?: string
  preview: MachineConfigurationPreviewDTO
}

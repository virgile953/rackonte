import type { Database } from 'bun:sqlite'
import type { AppDatabase } from '@monitoring/database'
import type {
  AgentConfigurationDefaultsDTO,
  AgentConfigurationPreviewDTO,
  AgentConfigurationProfileDTO,
  AgentConfigurationRevisionDTO,
  AgentConfigurationRevisionsDTO,
  BulkConfigurationAction,
  BulkConfigurationApplyDTO,
  BulkConfigurationPreviewDTO,
  ConfigOrigin,
  MachineConfigurationPreviewDTO,
  MonitoringConfig,
  MonitoringConfigPatch,
  MonitoringValidationIssue,
  ProfileDeletionImpactDTO,
} from '@monitoring/protocol'
import type { AppConfig } from '../../config.ts'
import type { EventBus } from '../../events.ts'
import type { Logger } from '../../logger.ts'
import {
  applyBulk as applyBulkImpl,
  bulkApplyResult as bulkApplyResultImpl,
  bulkFingerprint as bulkFingerprintImpl,
  bulkResults as bulkResultsImpl,
  planBulkMachine as planBulkMachineImpl,
  previewBulk as previewBulkImpl,
  validateBulkAction as validateBulkActionImpl,
} from './bulk-operations.ts'
import {
  getCatalog as getCatalogImpl,
  getDefaults as getDefaultsImpl,
  getMachineConfiguration as getMachineConfigurationImpl,
  getOverview as getOverviewImpl,
  getProfile as getProfileImpl,
  listProfiles as listProfilesImpl,
} from './catalog-reads.ts'
import { conflict } from './common.ts'
import { AgentConfigurationDelivery } from './delivery.ts'
import {
  computeLayerPlans as computeLayerPlansImpl,
  planLayerChange as planLayerChangeImpl,
  previewEnvelope as previewEnvelopeImpl,
  previewGlobal as previewGlobalImpl,
  updateGlobalDefaults as updateGlobalDefaultsImpl,
} from './global-defaults.ts'
import {
  previewMachine as previewMachineImpl,
  previewRollback as previewRollbackImpl,
  resetMachineConfiguration as resetMachineConfigurationImpl,
  retryMachine as retryMachineImpl,
  rollbackMachine as rollbackMachineImpl,
  updateMachineConfiguration as updateMachineConfigurationImpl,
} from './machine-operations.ts'
import type { MachineRow, ProfileRow, StateRow } from './mappers.ts'
import { planMachine as planMachineImpl } from './planner.ts'
import { PreviewRegistry, type PreviewScope } from './previews.ts'
import { deleteProfile as deleteProfileImpl } from './profile-deletion.ts'
import {
  assertUniqueProfileName as assertUniqueProfileNameImpl,
  createProfile as createProfileImpl,
  deletionImpact as deletionImpactImpl,
  duplicateProfile as duplicateProfileImpl,
  previewProfile as previewProfileImpl,
  updateProfile as updateProfileImpl,
  validatePatchInput as validatePatchInputImpl,
  validateProfileDescription as validateProfileDescriptionImpl,
  validateProfileName as validateProfileNameImpl,
} from './profiles.ts'
import {
  getRevision as getRevisionImpl,
  listRevisions as listRevisionsImpl,
  pruneRevisions as pruneRevisionsImpl,
} from './revisions.ts'
import {
  buildPreviewDto as buildPreviewDtoImpl,
  ensureState as ensureStateImpl,
  getGlobalSettings as getGlobalSettingsImpl,
  getProfileRow as getProfileRowImpl,
  layerContext as layerContextImpl,
  rawState as rawStateImpl,
  requireMachine as requireMachineImpl,
} from './state.ts'
import type {
  ActorContext,
  GlobalUpdateInput,
  LayerDraft,
  LayerPlan,
  MachinePlan,
  MachineProposalInput,
  ProfileUpdateInput,
} from './types.ts'
import {
  applyPlanInTransaction as applyPlanInTransactionImpl,
  ensurePlanAllowed as ensurePlanAllowedImpl,
} from './writer.ts'

export type {
  ActorContext,
  GlobalUpdateInput,
  MachineProposalInput,
  ProfileUpdateInput,
} from './types.ts'

export class AgentConfigurationService {
  readonly delivery: AgentConfigurationDelivery
  readonly previews: PreviewRegistry
  private pruneTimer: ReturnType<typeof setInterval> | null = null

  constructor(
    readonly db: AppDatabase,
    readonly sqlite: Database,
    config: AppConfig,
    readonly machinesService: { getRow(id: string): MachineRow | null },
    readonly bus: EventBus,
    logger: Logger,
    previews: PreviewRegistry = new PreviewRegistry(),
  ) {
    this.previews = previews
    this.delivery = new AgentConfigurationDelivery(
      db,
      config,
      machinesService as never,
      bus,
      logger,
    )
  }

  start(now = Date.now()): void {
    this.delivery.start(now)
    try {
      this.pruneRevisions()
    } catch {
      // Best-effort startup maintenance; scheduled pruning follows below.
    }
    if (!this.pruneTimer) {
      this.pruneTimer = setInterval(() => {
        try {
          this.pruneRevisions()
        } catch {
          // Non-fatal maintenance.
        }
      }, 3_600_000)
      this.pruneTimer.unref?.()
    }
  }

  stop(): void {
    if (this.pruneTimer) clearInterval(this.pruneTimer)
    this.pruneTimer = null
    this.delivery.stop()
  }

  setPublisher(publisher: Parameters<AgentConfigurationDelivery['setPublisher']>[0]): void {
    this.delivery.setPublisher(publisher)
  }

  emitChange(
    machineId: string,
    change:
      | 'desired'
      | 'applied'
      | 'limited'
      | 'rejected'
      | 'reverted'
      | 'capability'
      | 'local'
      | 'retrying'
      | 'out-of-sync'
      | 'delivered',
    status: string,
    revision: number,
  ): void {
    this.bus.emit('agent.configuration.changed', {
      machineId,
      change,
      status,
      revision,
    })
    this.bus.emit('agent.configuration.summary.changed', { machineId })
  }

  requireExpectedVersion(expected: number | undefined, current: number, message: string): void {
    if (expected === undefined) {
      conflict(
        'version_required',
        'An expectedVersion is required for this change. Reload the latest state and try again.',
        { currentVersion: current },
      )
    }
    if (expected !== current) {
      conflict('version_conflict', message, { currentVersion: current, expectedVersion: expected })
    }
  }

  issuePreview(fingerprint: string, scope: PreviewScope) {
    return this.previews.issue(fingerprint, scope)
  }

  verifyPreviewIssued(
    fingerprint: string | undefined,
    expectedFingerprint: string,
    scope: PreviewScope,
    options: { required?: boolean } = {},
  ): void {
    if (!fingerprint) {
      if (options.required) {
        conflict('preview_required', 'Generate and review a preview before applying this change.', {
          currentFingerprint: expectedFingerprint,
        })
      }
      return
    }
    if (fingerprint !== expectedFingerprint) {
      conflict(
        'stale_preview',
        'The configuration changed since this preview was generated. Refresh the preview and review your changes.',
        { currentFingerprint: expectedFingerprint },
      )
    }
    const { machineId, profileId, machineIds } = scope
    const verdict = this.previews.verify(fingerprint, {
      ...(machineId !== undefined ? { machineId } : {}),
      ...(profileId !== undefined ? { profileId } : {}),
      ...(machineIds !== undefined ? { machineIds } : {}),
    })
    if (verdict.verdict === 'missing' || verdict.verdict === 'expired') {
      conflict(
        'preview_expired',
        'This preview has expired or is no longer valid. Generate a new preview and review the changes.',
        { currentFingerprint: expectedFingerprint },
      )
    }
    if (verdict.verdict === 'scope_mismatch') {
      conflict(
        'stale_preview',
        'The configuration changed since this preview was generated. Refresh the preview and review your changes.',
        { currentFingerprint: expectedFingerprint },
      )
    }
  }

  requireMachine(machineId: string): MachineRow {
    return requireMachineImpl(this, machineId)
  }

  rawState(machineId: string): StateRow | undefined {
    return rawStateImpl(this, machineId)
  }

  ensureState(machineId: string, now = Date.now()): StateRow {
    return ensureStateImpl(this, machineId, now)
  }

  getGlobalSettings(): MonitoringConfigPatch {
    return getGlobalSettingsImpl(this)
  }

  getProfileRow(profileId: string | null | undefined): ProfileRow | undefined {
    return getProfileRowImpl(this, profileId)
  }

  layerContext(row: StateRow, profileSettings?: MonitoringConfigPatch) {
    return layerContextImpl(this, row, profileSettings)
  }

  buildPreviewDto(input: {
    machine: MachineRow
    row: StateRow
    proposedMode: 'local' | 'managed'
    proposedProfileId: string | null
    proposedProfileName: string | null
    proposedOverrides: MonitoringConfigPatch
    proposedConfig: MonitoringConfig | null
    proposedDigest: string | null
    resolved: { config: MonitoringConfig; origins: Record<string, ConfigOrigin> } | null
    changes: Array<{ field: string; before: unknown; after: unknown }>
    changed: boolean
    origins: Record<string, ConfigOrigin>
    validationIssues: MonitoringValidationIssue[]
    warnings: string[]
    unsupportedCollectors?: string[]
    supports: boolean
    online: boolean
    expectedDelivery: MachineConfigurationPreviewDTO['expectedDelivery']
    expectedRevision: number | null
    generation: string
    digest: string | null
    expectedVersion: number
    currentConfig: MonitoringConfig | null
    currentStatus: StateRow['deliveryStatus']
  }): MachineConfigurationPreviewDTO {
    return buildPreviewDtoImpl(this, input)
  }

  planMachine(
    machineId: string,
    input: MachineProposalInput,
    options: {
      forceRevision?: boolean
      source?: string
      action?: string
      layerDraft?: LayerDraft
    } = {},
  ): MachinePlan {
    return planMachineImpl(this, machineId, input, options)
  }

  ensurePlanAllowed(plan: MachinePlan, input: MachineProposalInput): void {
    ensurePlanAllowedImpl(this, plan, input)
  }

  applyPlanInTransaction(
    plan: MachinePlan,
    actor: ActorContext,
    options: {
      source?: string
      action?: string
      reason?: string | null
      expectedVersion?: number
    } = {},
  ): { revision: number | null; changed: boolean; status: string } {
    return applyPlanInTransactionImpl(this, plan, actor, options)
  }

  getCatalog() {
    return getCatalogImpl(this)
  }

  getDefaults() {
    return getDefaultsImpl(this)
  }

  getOverview() {
    return getOverviewImpl(this)
  }

  getMachineConfiguration(machineId: string) {
    return getMachineConfigurationImpl(this, machineId)
  }

  listProfiles(): AgentConfigurationProfileDTO[] {
    return listProfilesImpl(this)
  }

  getProfile(profileId: string): AgentConfigurationProfileDTO {
    return getProfileImpl(this, profileId)
  }

  assertUniqueProfileName(name: string, excludeId?: string): void {
    assertUniqueProfileNameImpl(this, name, excludeId)
  }

  validateProfileName(name: unknown): string {
    return validateProfileNameImpl(this, name)
  }

  validateProfileDescription(description: unknown): string {
    return validateProfileDescriptionImpl(this, description)
  }

  validatePatchInput(
    settings: unknown,
    resetFields?: string[],
  ): {
    patch: MonitoringConfigPatch
    resets: string[]
  } {
    return validatePatchInputImpl(this, settings, resetFields)
  }

  createProfile(
    input: { name: string; description?: string; settings?: MonitoringConfigPatch },
    actor: ActorContext,
  ): AgentConfigurationProfileDTO {
    return createProfileImpl(this, input, actor)
  }

  duplicateProfile(
    profileId: string,
    input: { name?: string; description?: string },
    actor: ActorContext,
  ): AgentConfigurationProfileDTO {
    return duplicateProfileImpl(this, profileId, input, actor)
  }

  deletionImpact(profileId: string): ProfileDeletionImpactDTO {
    return deletionImpactImpl(this, profileId)
  }

  computeLayerPlans(
    machineRows: MachineRow[],
    draft: LayerDraft,
    kind: 'global' | 'profile',
  ): Array<{ plan: MachinePlan; layerPlan: LayerPlan }> {
    return computeLayerPlansImpl(this, machineRows, draft, kind)
  }

  planLayerChange(machine: MachineRow, row: StateRow, draft: LayerDraft): LayerPlan {
    return planLayerChangeImpl(this, machine, row, draft)
  }

  previewGlobal(
    draft: {
      settings?: MonitoringConfigPatch
      resetFields?: string[]
    },
    options: { issue?: boolean } = {},
  ): AgentConfigurationPreviewDTO {
    return previewGlobalImpl(this, draft, options)
  }

  previewEnvelope(
    kind: AgentConfigurationPreviewDTO['kind'],
    fingerprint: string,
    previews: MachineConfigurationPreviewDTO[],
    options: { issue?: boolean; scope?: PreviewScope } = {},
  ): AgentConfigurationPreviewDTO {
    return previewEnvelopeImpl(this, kind, fingerprint, previews, options)
  }

  updateGlobalDefaults(
    input: GlobalUpdateInput,
    actor: ActorContext,
  ): {
    defaults: AgentConfigurationDefaultsDTO
    preview: AgentConfigurationPreviewDTO
    results: Array<{
      machineId: string
      machineName: string
      status: string
      code?: string
      message?: string
      revision?: number | null
    }>
    summary: { total: number; changed: number; unchanged: number; errors: number }
  } {
    return updateGlobalDefaultsImpl(this, input, actor)
  }

  previewProfile(
    profileId: string | null,
    draft: {
      name?: string
      description?: string
      settings?: MonitoringConfigPatch
      resetFields?: string[]
    },
    options: { issue?: boolean } = {},
  ): AgentConfigurationPreviewDTO {
    return previewProfileImpl(this, profileId, draft, options)
  }

  updateProfile(
    profileId: string,
    input: ProfileUpdateInput,
    actor: ActorContext,
  ): {
    profile: AgentConfigurationProfileDTO
    results: Array<{
      machineId: string
      machineName: string
      status: string
      code?: string
      message?: string
      revision?: number | null
    }>
    summary: { total: number; changed: number; unchanged: number; errors: number }
  } {
    return updateProfileImpl(this, profileId, input, actor)
  }

  deleteProfile(
    profileId: string,
    input: {
      strategy?: 'reassign' | 'global' | 'keep-as-overrides'
      targetProfileId?: string | null
      expectedVersion?: number
    },
    actor: ActorContext,
  ): {
    deleted: boolean
    strategy: string
    results: Array<{ machineId: string; status: string; revision?: number | null }>
    summary: { reassigned: number; changed: number; unchanged: number }
  } {
    return deleteProfileImpl(this, profileId, input, actor)
  }

  previewMachine(machineId: string, input: MachineProposalInput) {
    return previewMachineImpl(this, machineId, input)
  }

  updateMachineConfiguration(machineId: string, input: MachineProposalInput, actor: ActorContext) {
    return updateMachineConfigurationImpl(this, machineId, input, actor)
  }

  resetMachineConfiguration(
    machineId: string,
    input: {
      scope: 'overrides' | 'inheritance' | 'local'
      expectedVersion?: number
      previewFingerprint?: string
      reason?: string
    },
    actor: ActorContext,
  ) {
    return resetMachineConfigurationImpl(this, machineId, input, actor)
  }

  previewRollback(machineId: string, revision: number) {
    return previewRollbackImpl(this, machineId, revision)
  }

  rollbackMachine(
    machineId: string,
    input: {
      revision: number
      expectedVersion?: number
      previewFingerprint?: string
      reason?: string
    },
    actor: ActorContext,
  ) {
    return rollbackMachineImpl(this, machineId, input, actor)
  }

  retryMachine(
    machineId: string,
    input: { expectedVersion?: number; renewGeneration?: boolean; reason?: string },
    actor: ActorContext,
  ) {
    return retryMachineImpl(this, machineId, input, actor)
  }

  validateBulkAction(action: BulkConfigurationAction): void {
    validateBulkActionImpl(this, action)
  }

  planBulkMachine(
    machineId: string,
    action: BulkConfigurationAction,
  ): {
    plan: MachinePlan | null
    status: 'changed' | 'unchanged' | 'skipped' | 'error'
    code?: string
    message?: string
    preview: MachineConfigurationPreviewDTO
  } {
    return planBulkMachineImpl(this, machineId, action)
  }

  bulkResults(machineIds: string[], action: BulkConfigurationAction) {
    return bulkResultsImpl(this, machineIds, action)
  }

  bulkFingerprint(
    machineIds: string[],
    action: BulkConfigurationAction,
    entries: ReturnType<AgentConfigurationService['bulkResults']>,
  ): string {
    return bulkFingerprintImpl(this, machineIds, action, entries)
  }

  previewBulk(input: {
    machineIds: string[]
    action: BulkConfigurationAction
    reason?: string
  }): BulkConfigurationPreviewDTO {
    return previewBulkImpl(this, input)
  }

  applyBulk(
    input: {
      machineIds: string[]
      action: BulkConfigurationAction
      previewFingerprint: string
      reason?: string
    },
    actor: ActorContext,
  ): BulkConfigurationApplyDTO {
    return applyBulkImpl(this, input, actor)
  }

  bulkApplyResult(results: BulkConfigurationApplyDTO['results']): BulkConfigurationApplyDTO {
    return bulkApplyResultImpl(this, results)
  }

  listRevisions(
    machineId: string,
    input: { limit?: number; before?: number } = {},
  ): AgentConfigurationRevisionsDTO {
    return listRevisionsImpl(this, machineId, input)
  }

  getRevision(machineId: string, revision: number): AgentConfigurationRevisionDTO {
    return getRevisionImpl(this, machineId, revision)
  }

  pruneRevisions(maxPerMachine = 200): number {
    return pruneRevisionsImpl(this, maxPerMachine)
  }
}

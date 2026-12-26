import {
  agentConfigurationDefaults,
  agentConfigurationMachines,
  agentConfigurationProfiles,
  agentConfigurationRevisions,
  machines,
} from '@monitoring/database'
import type {
  AgentConfigurationDefaultsDTO,
  AgentConfigurationPreviewDTO,
  MachineConfigurationPreviewDTO,
  MonitoringConfigPatch,
  MonitoringValidationIssue,
} from '@monitoring/protocol'
import { MONITORING_CONFIG_SCHEMA_VERSION, validateMonitoringConfig } from '@monitoring/protocol'
import { eq } from 'drizzle-orm'
import { resolvePlatform } from '../platform.ts'
import { previewFingerprint } from './common.ts'
import {
  ensureDefaultsRow,
  getDefaultsRow,
  isMachineOnline,
  type MachineRow,
  parseStoredConfig,
  type StateRow,
  supportsManagedConfig,
} from './mappers.ts'
import type { PreviewScope } from './previews.ts'
import {
  configDigest,
  diffMonitoringConfigs,
  mergePatches,
  patchFingerprintValue,
  resetPatchFields,
  resolveMonitoringConfig,
} from './resolver.ts'
import type { AgentConfigurationService } from './service.ts'
import type {
  ActorContext,
  GlobalUpdateInput,
  LayerDraft,
  LayerPlan,
  MachinePlan,
} from './types.ts'

export function computeLayerPlans(
  ctx: AgentConfigurationService,
  machineRows: MachineRow[],
  draft: LayerDraft,
  kind: 'global' | 'profile',
): Array<{ plan: MachinePlan; layerPlan: LayerPlan }> {
  const plans: Array<{ plan: MachinePlan; layerPlan: LayerPlan }> = []
  for (const machine of machineRows) {
    const row = ctx.ensureState(machine.id)
    if (row.mode !== 'managed') continue
    const layerPlan = ctx.planLayerChange(machine, row, draft)
    if (
      kind === 'profile' &&
      draft.profileDraft &&
      row.profileId !== draft.profileDraft.profileId
    ) {
      continue
    }
    // planMachine is used for publishing/applying; build a compatible plan from layerPlan.
    const checked = validateMonitoringConfig(layerPlan.proposedConfig)
    const validationIssues: MonitoringValidationIssue[] = []
    if (!checked.ok) validationIssues.push(...checked.issues)
    const supports = supportsManagedConfig(machine)
    const online = isMachineOnline(machine)
    const revisionNeeded =
      validationIssues.length === 0 &&
      (row.desiredRevision < 1 ||
        row.desiredDigest !== layerPlan.proposedDigest ||
        !row.desiredConfig)
    const newRevision = revisionNeeded ? row.desiredRevision + 1 : null
    const warnings: string[] = []
    if (layerPlan.unsupportedCollectors.length > 0) {
      warnings.push(
        `Collectors unsupported on this machine were removed from the desired configuration: ${layerPlan.unsupportedCollectors.join(', ')}.`,
      )
    }
    if (!supports) {
      warnings.push(
        'This agent does not advertise monitoring_config.v1. Centralized configuration will not be delivered until the agent is upgraded.',
      )
    }
    if (!online)
      warnings.push(
        'The agent is offline. The latest configuration will be delivered when it reconnects.',
      )
    if (row.appliedLimitations && (row.appliedLimitations as unknown[]).length > 0) {
      warnings.push('The agent reported local restrictions and may apply a limited configuration.')
    }
    const expectedDelivery: MachineConfigurationPreviewDTO['expectedDelivery'] =
      validationIssues.length > 0
        ? 'rejected'
        : !revisionNeeded
          ? row.deliveryStatus === 'synchronized' || row.deliveryStatus === 'limited'
            ? (row.deliveryStatus as never)
            : (row.deliveryStatus as never)
          : !supports
            ? 'unsupported'
            : online
              ? 'awaiting-ack'
              : 'pending-reconnect'
    const preview: MachineConfigurationPreviewDTO = {
      machineId: machine.id,
      machineName: machine.displayName,
      currentOwnership: 'managed',
      proposedOwnership: 'managed',
      ownershipChange: null,
      currentProfileId: row.profileId,
      proposedProfileId: row.profileId,
      proposedProfileName: ctx.getProfileRow(row.profileId)?.name ?? null,
      currentOverrides: row.overrides as MonitoringConfigPatch,
      proposedOverrides: row.overrides as MonitoringConfigPatch,
      currentConfig: parseStoredConfig(row.desiredConfig) ?? layerPlan.beforeConfig,
      proposedConfig: layerPlan.proposedConfig,
      changes: diffMonitoringConfigs(layerPlan.beforeConfig, layerPlan.proposedConfig),
      changed: revisionNeeded,
      origins: layerPlan.proposedOrigins,
      validationIssues,
      warnings,
      ...(layerPlan.unsupportedCollectors.length > 0
        ? { unsupportedCollectors: [...layerPlan.unsupportedCollectors] }
        : {}),
      supportsManagement: supports,
      online,
      unsupported: !supports,
      locallyRestricted: ((row.appliedLimitations ?? []) as unknown[]).length > 0,
      expectedDelivery,
      expectedRevision: revisionNeeded ? newRevision : row.desiredRevision || null,
      generation: row.generation,
      digest: revisionNeeded ? layerPlan.proposedDigest : row.desiredDigest,
      expectedVersion: row.version,
      currentStatus: row.deliveryStatus as never,
    }
    const plan = {
      machine,
      row,
      proposedMode: 'managed' as const,
      proposedProfileId: row.profileId,
      proposedProfileName: ctx.getProfileRow(row.profileId)?.name ?? null,
      proposedOverrides: row.overrides as MonitoringConfigPatch,
      proposedConfig: layerPlan.proposedConfig,
      proposedDigest: layerPlan.proposedDigest,
      revisionNeeded,
      newRevision,
      metadataChanged: false,
      willMutate: revisionNeeded,
      validationIssues,
      warnings,
      preview,
      fingerprint: previewFingerprint({
        kind,
        machineId: machine.id,
        version: row.version,
        desiredRevision: row.desiredRevision,
        proposedDigest: layerPlan.proposedDigest,
        globalSettings: patchFingerprintValue(draft.globalSettings),
        profileDraft: draft.profileDraft ?? null,
      }),
      supports,
      online,
      rollbackTarget: null,
      source: kind === 'global' ? 'global' : 'profile',
      action: kind === 'global' ? 'global-defaults.update' : 'profile.update',
      reason: null,
    } satisfies MachinePlan
    plans.push({ plan, layerPlan })
  }
  return plans
}

export function planLayerChange(
  ctx: AgentConfigurationService,
  machine: MachineRow,
  row: StateRow,
  draft: LayerDraft,
): LayerPlan {
  void machine
  const current = ctx.layerContext(row)
  const profile = draft.profileDraft
  const proposedProfilePatch =
    profile && row.profileId === profile.profileId ? profile.settings : current.profilePatch
  const proposed = resolveMonitoringConfig({
    global: draft.globalSettings,
    profile: proposedProfilePatch,
    machine: row.overrides as MonitoringConfigPatch,
    platform: resolvePlatform({
      platform: machine.platform,
      os: machine.os,
      capabilities: machine.capabilities,
    }),
    supportedCollectors: row.reportedSupportedCollectors,
  })
  return {
    beforeConfig: parseStoredConfig(row.desiredConfig) ?? current.resolved.config,
    beforeOrigins: current.resolved.origins,
    proposedConfig: proposed.config,
    proposedDigest: configDigest('managed', proposed.config),
    proposedOrigins: proposed.origins,
    unsupportedCollectors: proposed.unsupportedCollectors,
  }
}

export function previewGlobal(
  ctx: AgentConfigurationService,
  draft: {
    settings?: MonitoringConfigPatch
    resetFields?: string[]
  },
  options: { issue?: boolean } = {},
): AgentConfigurationPreviewDTO {
  const current = getDefaultsRow(ctx.db)?.settings as MonitoringConfigPatch | undefined
  const { patch, resets } = ctx.validatePatchInput(draft.settings, draft.resetFields)
  const proposed = resetPatchFields(mergePatches(current ?? {}, patch), resets)
  const layerDraft: LayerDraft = { globalSettings: proposed }
  const machineRows = ctx.db.select().from(machines).all()
  const computed = ctx.computeLayerPlans(machineRows, layerDraft, 'global')
  const globalVersion = getDefaultsRow(ctx.db)?.version ?? 1
  const profiles = ctx.db.select().from(agentConfigurationProfiles).all()
  const fingerprint = previewFingerprint({
    kind: 'global',
    globalVersion,
    proposed: patchFingerprintValue(proposed),
    machines: computed.map(({ plan }) => ({
      id: plan.machine.id,
      version: plan.row.version,
      desiredRevision: plan.row.desiredRevision,
      desiredDigest: plan.row.desiredDigest,
    })),
    profiles: profiles.map((profile) => ({ id: profile.id, version: profile.version })),
  })
  const previews = computed.map(({ plan }) => plan.preview)
  return ctx.previewEnvelope('global', fingerprint, previews, {
    issue: options.issue,
    scope: { kind: 'global' },
  })
}

export function previewEnvelope(
  ctx: AgentConfigurationService,
  kind: AgentConfigurationPreviewDTO['kind'],
  fingerprint: string,
  previews: MachineConfigurationPreviewDTO[],
  options: { issue?: boolean; scope?: PreviewScope } = {},
): AgentConfigurationPreviewDTO {
  const issued =
    options.issue === false
      ? { generatedAt: ctx.previews.now(), expiresAt: ctx.previews.now() + 15 * 60_000 }
      : ctx.issuePreview(fingerprint, options.scope ?? { kind: kind as PreviewScope['kind'] })
  return {
    fingerprint,
    generatedAt: issued.generatedAt,
    kind,
    expiresAt: issued.expiresAt,
    machines: previews,
    summary: {
      total: previews.length,
      changed: previews.filter(
        (preview) => preview.changed && preview.validationIssues.length === 0,
      ).length,
      unchanged: previews.filter(
        (preview) => !preview.changed && preview.validationIssues.length === 0,
      ).length,
      invalid: previews.filter((preview) => preview.validationIssues.length > 0).length,
      offline: previews.filter((preview) => !preview.online).length,
      unsupported: previews.filter((preview) => preview.unsupported).length,
      locallyRestricted: previews.filter((preview) => preview.locallyRestricted).length,
    },
  }
}

export function updateGlobalDefaults(
  ctx: AgentConfigurationService,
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
  const defaultsRow = ensureDefaultsRow(ctx.db)
  ctx.requireExpectedVersion(
    input.expectedVersion,
    defaultsRow.version,
    'Global defaults changed by another request. Refresh and review your changes.',
  )
  const { patch, resets } = ctx.validatePatchInput(input.settings, input.resetFields)
  const proposed = resetPatchFields(
    mergePatches(defaultsRow.settings as MonitoringConfigPatch, patch),
    resets,
  )
  const preview = ctx.previewGlobal({ settings: proposed }, { issue: false })
  ctx.verifyPreviewIssued(
    input.previewFingerprint,
    preview.fingerprint,
    { kind: 'global' },
    { required: true },
  )
  const machineRows = ctx.db.select().from(machines).all()
  const computed = ctx.computeLayerPlans(machineRows, { globalSettings: proposed }, 'global')
  const now = Date.now()
  const changedIds: string[] = []
  const results: Array<{
    machineId: string
    machineName: string
    status: string
    code?: string
    message?: string
    revision?: number | null
  }> = []
  ctx.sqlite.transaction(() => {
    ctx.db
      .update(agentConfigurationDefaults)
      .set({
        settings: proposed,
        version: defaultsRow.version + 1,
        updatedAt: now,
        updatedBy: actor.id,
      })
      .where(eq(agentConfigurationDefaults.id, 'global'))
      .run()
    for (const { plan } of computed) {
      if (plan.validationIssues.length > 0) {
        results.push({
          machineId: plan.machine.id,
          machineName: plan.machine.displayName,
          status: 'error',
          code: plan.validationIssues[0]!.code,
          message: plan.validationIssues[0]!.message,
        })
        continue
      }
      if (!plan.revisionNeeded) {
        results.push({
          machineId: plan.machine.id,
          machineName: plan.machine.displayName,
          status: 'unchanged',
        })
        continue
      }
      const fresh = ctx.rawState(plan.machine.id)
      if (!fresh) continue
      const revision = fresh.desiredRevision + 1
      ctx.db
        .update(agentConfigurationMachines)
        .set({
          desiredRevision: revision,
          desiredDigest: plan.proposedDigest,
          desiredConfig: plan.proposedConfig,
          deliveryStatus: plan.supports ? 'pending' : 'unsupported',
          retryCount: 0,
          nextRetryAt: null,
          lastFailureCode: null,
          lastFailureRevision: null,
          lastFailureAt: null,
          updatedAt: now,
          updatedBy: actor.id,
        })
        .where(eq(agentConfigurationMachines.machineId, plan.machine.id))
        .run()
      ctx.db
        .insert(agentConfigurationRevisions)
        .values({
          machineId: plan.machine.id,
          revision,
          generation: fresh.generation,
          mode: 'managed',
          digest: plan.proposedDigest as string,
          schemaVersion: MONITORING_CONFIG_SCHEMA_VERSION,
          effectiveConfig: plan.proposedConfig,
          previousRevision: fresh.desiredRevision > 0 ? fresh.desiredRevision : null,
          previousDigest: fresh.desiredDigest,
          source: 'global',
          action: 'global-defaults.update',
          actorType: actor.type ?? 'user',
          actorId: actor.id,
          profileId: fresh.profileId,
          reason: input.reason?.trim() || null,
          createdAt: now,
        })
        .run()
      changedIds.push(plan.machine.id)
      results.push({
        machineId: plan.machine.id,
        machineName: plan.machine.displayName,
        status: 'changed',
        revision,
      })
    }
  })()
  for (const machineId of changedIds) {
    ctx.emitChange(machineId, 'desired', 'pending', ctx.rawState(machineId)?.desiredRevision ?? 0)
    ctx.delivery.publishMachine(machineId, now)
  }
  ctx.bus.emit('agent.configuration.summary.changed', { machineId: null })
  return {
    defaults: ctx.getDefaults(),
    preview,
    results,
    summary: {
      total: results.length,
      changed: results.filter((item) => item.status === 'changed').length,
      unchanged: results.filter((item) => item.status === 'unchanged').length,
      errors: results.filter((item) => item.status === 'error').length,
    },
  }
}

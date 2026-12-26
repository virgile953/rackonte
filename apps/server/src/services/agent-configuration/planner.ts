import { agentConfigurationRevisions } from '@monitoring/database'
import type {
  ConfigOrigin,
  MachineConfigurationPreviewDTO,
  MonitoringConfig,
  MonitoringConfigPatch,
  MonitoringValidationIssue,
} from '@monitoring/protocol'
import { validateMonitoringConfig } from '@monitoring/protocol'
import { and, eq } from 'drizzle-orm'
import { resolvePlatform } from '../platform.ts'
import {
  AgentConfigurationError,
  effectiveAvailabilityWindows,
  previewFingerprint,
} from './common.ts'
import {
  fullPatchFromConfig,
  invalidResetFields,
  isSynchronizedStatus,
  validResetFields,
} from './helpers.ts'
import { isMachineOnline, parseStoredConfig, supportsManagedConfig } from './mappers.ts'
import {
  configDigest,
  diffMonitoringConfigs,
  filterConfigForCapabilities,
  localSnapshotDigest,
  mergePatches,
  normalizePatch,
  patchFingerprintValue,
  patchIsEmpty,
  resetPatchFields,
  resolveMonitoringConfig,
  validateConfigPatch,
} from './resolver.ts'
import type { AgentConfigurationService } from './service.ts'
import type { LayerDraft, MachinePlan, MachineProposalInput } from './types.ts'

export function planMachine(
  ctx: AgentConfigurationService,
  machineId: string,
  input: MachineProposalInput,
  options: {
    forceRevision?: boolean
    source?: string
    action?: string
    layerDraft?: LayerDraft
  } = {},
): MachinePlan {
  const machine = ctx.requireMachine(machineId)
  const row = ctx.ensureState(machineId)
  const supports = supportsManagedConfig(machine)
  const online = isMachineOnline(machine)
  const validationIssues: MonitoringValidationIssue[] = []
  const warnings: string[] = []
  const rollbackTarget =
    input.rollbackToRevision !== undefined
      ? (ctx.db
          .select()
          .from(agentConfigurationRevisions)
          .where(
            and(
              eq(agentConfigurationRevisions.machineId, machineId),
              eq(agentConfigurationRevisions.revision, input.rollbackToRevision),
            ),
          )
          .get() ?? null)
      : null
  if (input.rollbackToRevision !== undefined && !rollbackTarget) {
    throw new AgentConfigurationError(404, 'revision_not_found', 'Configuration revision not found')
  }

  const current = ctx.layerContext(row)
  const currentConfig =
    row.mode === 'managed'
      ? (parseStoredConfig(row.desiredConfig) ?? current.resolved.config)
      : parseStoredConfig(row.appliedConfig)

  let proposedMode: 'local' | 'managed' = input.mode ?? (row.mode as 'local' | 'managed')
  let proposedProfileId: string | null = row.profileId
  let proposedOverrides: MonitoringConfigPatch = normalizePatch(
    row.overrides as MonitoringConfigPatch,
  )
  let proposedConfig: MonitoringConfig | null = null
  let proposedResolved = current.resolved
  let proposedOrigins: Record<string, ConfigOrigin> = current.resolved.origins
  let unsupportedCollectors: string[] = []
  const machinePlatform = resolvePlatform({
    platform: machine.platform,
    os: machine.os,
    capabilities: machine.capabilities,
  })

  if (rollbackTarget) {
    if (rollbackTarget.mode === 'local') {
      proposedMode = 'local'
      proposedProfileId = null
      proposedOverrides = {}
      proposedConfig = null
      proposedResolved = current.resolved
      proposedOrigins = {}
    } else {
      const historical = parseStoredConfig(rollbackTarget.effectiveConfig)
      if (!historical) {
        validationIssues.push({
          field: 'rollbackToRevision',
          code: 'invalid_configuration',
          message: 'The historical revision does not contain a valid managed configuration',
        })
      } else {
        proposedMode = 'managed'
        const targetProfile = ctx.getProfileRow(rollbackTarget.profileId)
        proposedProfileId = targetProfile ? rollbackTarget.profileId : null
        proposedOverrides = fullPatchFromConfig(historical)
        const filtered = filterConfigForCapabilities(historical, {
          platform: machinePlatform,
          supportedCollectors: row.reportedSupportedCollectors,
        })
        proposedConfig = filtered.config
        unsupportedCollectors = filtered.unsupportedCollectors
        proposedResolved = {
          config: filtered.config,
          origins: {},
          unsupportedCollectors: filtered.unsupportedCollectors,
        }
        proposedOrigins = {}
        const checked = validateMonitoringConfig(filtered.config)
        if (!checked.ok) {
          for (const issue of checked.issues) validationIssues.push(issue)
        }
      }
    }
  } else if (proposedMode === 'local') {
    if (
      input.mode === undefined &&
      (input.profileId !== undefined ||
        (input.overrides && !patchIsEmpty(input.overrides)) ||
        (input.resetOverrides?.length ?? 0) > 0)
    ) {
      validationIssues.push({
        field: 'mode',
        code: 'local_ownership',
        message: 'Centralized profiles and overrides require managed mode',
      })
    }
    if (input.profileId !== undefined && input.profileId !== null) {
      validationIssues.push({
        field: 'profileId',
        code: 'local_ownership',
        message: 'Profiles cannot be assigned while the machine is locally configured',
      })
    }
    if (input.mode === 'local' && input.overrides && !patchIsEmpty(input.overrides)) {
      validationIssues.push({
        field: 'overrides',
        code: 'local_ownership',
        message: 'Overrides cannot be set while the machine is locally configured',
      })
    }
    proposedMode = 'local'
    proposedProfileId = null
    proposedOverrides = {}
    proposedConfig = null
    proposedResolved = current.resolved
    proposedOrigins = {}
  } else {
    let patch = normalizePatch(
      row.mode === 'managed' ? (row.overrides as MonitoringConfigPatch) : {},
    )
    if (input.overrides !== undefined) {
      const checked = validateConfigPatch(input.overrides)
      if (!checked.ok || !checked.patch) {
        validationIssues.push(...checked.issues)
      } else {
        patch = mergePatches(patch, checked.patch)
      }
    }
    if (input.resetOverrides && input.resetOverrides.length > 0) {
      const invalid = invalidResetFields(input.resetOverrides)
      for (const field of invalid) {
        validationIssues.push({
          field,
          code: 'unknown-setting',
          message: `Unknown override field "${field}"`,
        })
      }
      patch = resetPatchFields(patch, validResetFields(input.resetOverrides))
    }
    proposedProfileId =
      input.profileId !== undefined
        ? input.profileId
        : row.mode === 'managed'
          ? row.profileId
          : null
    const proposedProfile = proposedProfileId ? ctx.getProfileRow(proposedProfileId) : undefined
    if (proposedProfileId && !proposedProfile) {
      validationIssues.push({
        field: 'profileId',
        code: 'invalid_profile',
        message: 'The selected profile does not exist',
      })
    }
    const globalSettings = options.layerDraft?.globalSettings ?? current.global
    const draftProfileSettings =
      options.layerDraft?.profileDraft &&
      options.layerDraft.profileDraft.profileId === proposedProfileId
        ? options.layerDraft.profileDraft.settings
        : undefined
    const profilePatch =
      draftProfileSettings !== undefined
        ? draftProfileSettings
        : ((proposedProfile?.settings ?? null) as MonitoringConfigPatch | null)
    const resolved = resolveMonitoringConfig({
      global: globalSettings,
      profile: profilePatch,
      machine: patch,
      platform: machinePlatform,
      supportedCollectors: row.reportedSupportedCollectors,
    })
    proposedOverrides = patch
    proposedConfig = resolved.config
    proposedResolved = resolved
    proposedOrigins = resolved.origins
    unsupportedCollectors = resolved.unsupportedCollectors
    const checked = validateMonitoringConfig(proposedConfig)
    if (!checked.ok) validationIssues.push(...checked.issues)
  }

  const proposedDigest =
    proposedMode === 'managed' && proposedConfig
      ? configDigest('managed', proposedConfig)
      : localSnapshotDigest()

  let revisionNeeded: boolean
  if (options.forceRevision) revisionNeeded = true
  else if (proposedMode === 'managed') {
    revisionNeeded =
      row.mode !== 'managed' ||
      row.desiredRevision < 1 ||
      row.desiredDigest !== proposedDigest ||
      !row.desiredConfig
  } else {
    revisionNeeded = row.mode !== 'local'
  }
  if (validationIssues.length > 0) revisionNeeded = false

  let changes: Array<{ field: string; before: unknown; after: unknown }> = []
  if (proposedMode === 'managed' && proposedConfig) {
    if (currentConfig) changes = diffMonitoringConfigs(currentConfig, proposedConfig)
    else if (row.mode === 'managed')
      changes = diffMonitoringConfigs(current.resolved.config, proposedConfig)
  } else if (row.mode === 'managed') {
    changes = [{ field: 'ownership', before: 'managed', after: 'local' }]
  }

  const metadataChanged =
    proposedMode !== row.mode ||
    proposedProfileId !== row.profileId ||
    JSON.stringify(proposedOverrides) !== JSON.stringify(row.overrides)
  const willMutate = revisionNeeded || metadataChanged
  const newRevision = revisionNeeded ? row.desiredRevision + 1 : null
  const expectedRevision = revisionNeeded
    ? newRevision
    : row.desiredRevision > 0
      ? row.desiredRevision
      : null
  const digest = revisionNeeded
    ? proposedMode === 'managed'
      ? proposedDigest
      : localSnapshotDigest()
    : row.desiredDigest

  if (unsupportedCollectors.length > 0) {
    warnings.push(
      `Collectors unsupported on this machine were removed from the desired configuration: ${unsupportedCollectors.join(', ')}.`,
    )
  }
  if (!supports) {
    warnings.push(
      'This agent does not advertise monitoring_config.v1. Centralized configuration will not be delivered until the agent is upgraded.',
    )
  }
  if (!online) {
    warnings.push(
      'The agent is offline. The latest configuration will be delivered when it reconnects.',
    )
  }
  if (row.appliedLimitations && (row.appliedLimitations as unknown[]).length > 0) {
    warnings.push(
      'The agent reported local restrictions. It may apply a limited version of the requested configuration.',
    )
  }
  if (proposedMode === 'local' && row.mode === 'managed') {
    warnings.push(
      'The agent will restore its original local configuration values when it applies the removal snapshot.',
    )
  }
  const heartbeatMs =
    proposedConfig?.intervals.heartbeat ?? current.resolved.config.intervals.heartbeat ?? 10_000
  const windows = effectiveAvailabilityWindows(
    machine.unreachableAfterSeconds,
    machine.offlineAfterSeconds,
    heartbeatMs,
  )
  if (
    windows.unreachableSeconds > machine.unreachableAfterSeconds ||
    windows.offlineSeconds > machine.offlineAfterSeconds
  ) {
    warnings.push(
      `Availability thresholds will be extended to ${windows.unreachableSeconds}s unreachable / ${windows.offlineSeconds}s offline so a ${heartbeatMs}ms heartbeat cannot falsely mark the agent offline.`,
    )
  }

  let expectedDelivery: MachineConfigurationPreviewDTO['expectedDelivery']
  if (validationIssues.length > 0) {
    expectedDelivery = row.deliveryStatus as never
  } else if (!revisionNeeded) {
    if (!supports) expectedDelivery = 'unsupported'
    else if (proposedMode === 'managed' && isSynchronizedStatus(row)) {
      expectedDelivery = row.appliedStatus === 'limited' ? 'limited' : 'synchronized'
    } else expectedDelivery = row.deliveryStatus as never
  } else if (!supports) {
    expectedDelivery = 'unsupported'
  } else if (!online) {
    expectedDelivery = 'pending-reconnect'
  } else {
    expectedDelivery = 'awaiting-ack'
  }

  const preview = ctx.buildPreviewDto({
    machine,
    row,
    proposedMode,
    proposedProfileId,
    proposedProfileName: ctx.getProfileRow(proposedProfileId)?.name ?? null,
    proposedOverrides,
    proposedConfig,
    proposedDigest,
    resolved: proposedResolved,
    changes,
    changed: revisionNeeded,
    origins: proposedMode === 'managed' ? proposedOrigins : {},
    validationIssues,
    warnings,
    unsupportedCollectors,
    supports,
    online,
    expectedDelivery,
    expectedRevision,
    generation: row.generation,
    digest,
    expectedVersion: row.version,
    currentConfig,
    currentStatus: row.deliveryStatus as never,
  })

  const fingerprint = previewFingerprint({
    kind: rollbackTarget ? 'rollback' : 'machine',
    machineId,
    version: row.version,
    generation: row.generation,
    desiredRevision: row.desiredRevision,
    desiredDigest: row.desiredDigest,
    globalVersion: current.globalVersion,
    currentProfileVersion: current.profileVersion,
    proposedProfileVersion: proposedProfileId
      ? (ctx.getProfileRow(proposedProfileId)?.version ?? null)
      : null,
    proposedMode,
    proposedProfileId,
    proposedOverrides: patchFingerprintValue(proposedOverrides),
    proposedDigest,
    revisionNeeded,
    supports,
    online,
    rollbackToRevision: input.rollbackToRevision ?? null,
    forceRevision: Boolean(options.forceRevision),
    globalSettingsFingerprint: options.layerDraft
      ? patchFingerprintValue(options.layerDraft.globalSettings)
      : null,
    profileDraft: options.layerDraft?.profileDraft
      ? {
          profileId: options.layerDraft.profileDraft.profileId,
          settings: patchFingerprintValue(options.layerDraft.profileDraft.settings),
        }
      : null,
  })

  const source = options.source ?? (rollbackTarget ? 'rollback' : 'machine')
  const action =
    options.action ??
    (rollbackTarget
      ? 'rollback'
      : proposedMode === 'local' && row.mode === 'managed'
        ? 'local'
        : proposedMode === 'managed' && row.mode === 'local'
          ? 'centralize'
          : proposedProfileId !== row.profileId
            ? 'assign-profile'
            : 'update-overrides')

  return {
    machine,
    row,
    proposedMode,
    proposedProfileId,
    proposedProfileName: ctx.getProfileRow(proposedProfileId)?.name ?? null,
    proposedOverrides,
    proposedConfig,
    proposedDigest,
    revisionNeeded,
    newRevision,
    metadataChanged,
    willMutate,
    validationIssues,
    warnings,
    preview,
    fingerprint,
    supports,
    online,
    rollbackTarget,
    source,
    action,
    reason: input.reason?.trim() || null,
  }
}

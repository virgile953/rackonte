import { randomUUID } from 'node:crypto'
import {
  agentConfigurationMachines,
  agentConfigurationProfiles,
  agentConfigurationRevisions,
  machines,
} from '@monitoring/database'
import type {
  AgentConfigurationPreviewDTO,
  AgentConfigurationProfileDTO,
  MachineConfigurationPreviewDTO,
  MonitoringConfigPatch,
  MonitoringValidationIssue,
  ProfileDeletionImpactDTO,
} from '@monitoring/protocol'
import { MONITORING_CONFIG_SCHEMA_VERSION, validateMonitoringConfig } from '@monitoring/protocol'
import { eq } from 'drizzle-orm'
import { AgentConfigurationError, conflict, previewFingerprint } from './common.ts'
import { invalidResetFields, profileNameValid, validResetFields } from './helpers.ts'
import {
  getDefaultsRow,
  isMachineOnline,
  parseStoredConfig,
  profileDto,
  supportsManagedConfig,
} from './mappers.ts'
import {
  diffMonitoringConfigs,
  mergePatches,
  normalizePatch,
  patchFingerprintValue,
  resetPatchFields,
  validateConfigPatch,
} from './resolver.ts'
import type { AgentConfigurationService } from './service.ts'
import type { ActorContext, MachinePlan, ProfileUpdateInput } from './types.ts'

export function assertUniqueProfileName(
  ctx: AgentConfigurationService,
  name: string,
  excludeId?: string,
): void {
  const normalized = name.trim().toLowerCase()
  const existing = ctx.db
    .select()
    .from(agentConfigurationProfiles)
    .all()
    .find((row) => row.id !== excludeId && row.name.trim().toLowerCase() === normalized)
  if (existing) {
    conflict('profile_name_conflict', 'A profile with this name already exists', {
      profileId: existing.id,
    })
  }
}

export function validateProfileName(_ctx: AgentConfigurationService, name: unknown): string {
  if (typeof name !== 'string' || !profileNameValid(name)) {
    throw new AgentConfigurationError(
      400,
      'invalid_profile_name',
      'Profile name must be between 1 and 80 characters',
    )
  }
  return name.trim()
}

export function validateProfileDescription(
  _ctx: AgentConfigurationService,
  description: unknown,
): string {
  if (description === undefined) return ''
  if (typeof description !== 'string' || description.length > 500) {
    throw new AgentConfigurationError(
      400,
      'invalid_profile_description',
      'Profile description must be at most 500 characters',
    )
  }
  return description.trim()
}

export function validatePatchInput(
  _ctx: AgentConfigurationService,
  settings: unknown,
  resetFields?: string[],
): {
  patch: MonitoringConfigPatch
  resets: string[]
} {
  let patch: MonitoringConfigPatch = {}
  if (settings !== undefined) {
    const checked = validateConfigPatch(settings)
    if (!checked.ok || !checked.patch) {
      const issue = checked.issues[0]
      throw new AgentConfigurationError(
        400,
        'invalid_configuration',
        issue?.message ?? 'Invalid configuration settings',
        { issues: checked.issues },
      )
    }
    patch = checked.patch
  }
  const resets = resetFields ?? []
  if (!Array.isArray(resets) || resets.some((field) => typeof field !== 'string')) {
    throw new AgentConfigurationError(
      400,
      'invalid_reset',
      'resetFields must be an array of field names',
    )
  }
  const invalid = invalidResetFields(resets)
  if (invalid.length > 0) {
    throw new AgentConfigurationError(
      400,
      'invalid_reset',
      `Unknown field(s) to reset: ${invalid.join(', ')}`,
    )
  }
  return { patch, resets: validResetFields(resets) }
}

export function createProfile(
  ctx: AgentConfigurationService,
  input: { name: string; description?: string; settings?: MonitoringConfigPatch },
  actor: ActorContext,
): AgentConfigurationProfileDTO {
  const name = ctx.validateProfileName(input.name)
  ctx.assertUniqueProfileName(name)
  const description = ctx.validateProfileDescription(input.description)
  const { patch } = ctx.validatePatchInput(input.settings)
  const id = randomUUID()
  const now = Date.now()
  ctx.db
    .insert(agentConfigurationProfiles)
    .values({
      id,
      name,
      description,
      settings: patch,
      version: 1,
      createdAt: now,
      createdBy: actor.id,
      updatedAt: now,
      updatedBy: actor.id,
    })
    .run()
  ctx.bus.emit('agent.configuration.summary.changed', { machineId: null })
  return ctx.getProfile(id)
}

export function duplicateProfile(
  ctx: AgentConfigurationService,
  profileId: string,
  input: { name?: string; description?: string },
  actor: ActorContext,
): AgentConfigurationProfileDTO {
  const source = ctx.getProfileRow(profileId)
  if (!source) throw new AgentConfigurationError(404, 'profile_not_found', 'Profile not found')
  let name = input.name?.trim()
  if (!name) {
    const base = `${source.name} (copy)`
    name = base
    let suffix = 2
    while (true) {
      const normalized = name.trim().toLowerCase()
      const exists = ctx.db
        .select({ name: agentConfigurationProfiles.name })
        .from(agentConfigurationProfiles)
        .all()
        .some((row) => row.name.trim().toLowerCase() === normalized)
      if (!exists) break
      name = `${base} ${suffix}`
      suffix += 1
    }
  }
  return ctx.createProfile(
    {
      name,
      description: input.description ?? source.description,
      settings: source.settings as MonitoringConfigPatch,
    },
    actor,
  )
}

export function deletionImpact(
  ctx: AgentConfigurationService,
  profileId: string,
): ProfileDeletionImpactDTO {
  const profile = ctx.getProfileRow(profileId)
  if (!profile) throw new AgentConfigurationError(404, 'profile_not_found', 'Profile not found')
  const assigned = ctx.db
    .select({
      id: machines.id,
      displayName: machines.displayName,
      hostname: machines.hostname,
      mode: agentConfigurationMachines.mode,
    })
    .from(agentConfigurationMachines)
    .innerJoin(machines, eq(machines.id, agentConfigurationMachines.machineId))
    .where(eq(agentConfigurationMachines.profileId, profileId))
    .all()
  return {
    profile: profileDto(ctx.db, profile),
    assignedCount: assigned.length,
    machines: assigned,
    options: ['reassign', 'global', 'keep-as-overrides'],
  }
}

export function previewProfile(
  ctx: AgentConfigurationService,
  profileId: string | null,
  draft: {
    name?: string
    description?: string
    settings?: MonitoringConfigPatch
    resetFields?: string[]
  },
  options: { issue?: boolean } = {},
): AgentConfigurationPreviewDTO {
  const existing = profileId ? ctx.getProfileRow(profileId) : undefined
  if (profileId && !existing) {
    throw new AgentConfigurationError(404, 'profile_not_found', 'Profile not found')
  }
  const { patch, resets } = ctx.validatePatchInput(draft.settings, draft.resetFields)
  const proposed = existing
    ? resetPatchFields(mergePatches(existing.settings as MonitoringConfigPatch, patch), resets)
    : normalizePatch(patch)
  const global = ctx.getGlobalSettings()
  const machineRows = ctx.db.select().from(machines).all()
  const computed: Array<{ plan: MachinePlan }> = []
  for (const machine of machineRows) {
    const row = ctx.ensureState(machine.id)
    if (row.mode !== 'managed') continue
    if (profileId && row.profileId !== profileId) continue
    if (!profileId) continue
    const layerPlan = ctx.planLayerChange(machine, row, {
      globalSettings: global,
      profileDraft: { profileId, settings: proposed },
    })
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
    const preview: MachineConfigurationPreviewDTO = {
      machineId: machine.id,
      machineName: machine.displayName,
      currentOwnership: 'managed',
      proposedOwnership: 'managed',
      ownershipChange: null,
      currentProfileId: row.profileId,
      proposedProfileId: row.profileId,
      proposedProfileName: existing?.name ?? null,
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
      expectedDelivery:
        validationIssues.length > 0
          ? 'rejected'
          : !revisionNeeded
            ? (row.deliveryStatus as never)
            : !supports
              ? 'unsupported'
              : online
                ? 'awaiting-ack'
                : 'pending-reconnect',
      expectedRevision: revisionNeeded ? newRevision : row.desiredRevision || null,
      generation: row.generation,
      digest: revisionNeeded ? layerPlan.proposedDigest : row.desiredDigest,
      expectedVersion: row.version,
      currentStatus: row.deliveryStatus as never,
    }
    computed.push({
      plan: {
        machine,
        row,
        proposedMode: 'managed',
        proposedProfileId: row.profileId,
        proposedProfileName: existing?.name ?? null,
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
        fingerprint: '',
        supports,
        online,
        rollbackTarget: null,
        source: 'profile',
        action: 'profile.update',
        reason: null,
      },
    })
  }
  const fingerprint = previewFingerprint({
    kind: 'profile',
    profileId,
    version: existing?.version ?? null,
    proposed: patchFingerprintValue(proposed),
    machines: computed.map(({ plan }) => ({
      id: plan.machine.id,
      version: plan.row.version,
      desiredRevision: plan.row.desiredRevision,
      desiredDigest: plan.row.desiredDigest,
    })),
    globalVersion: getDefaultsRow(ctx.db)?.version ?? 1,
  })
  return ctx.previewEnvelope(
    'profile',
    fingerprint,
    computed.map(({ plan }) => plan.preview),
    { issue: options.issue, scope: { kind: 'profile', profileId } },
  )
}

export function updateProfile(
  ctx: AgentConfigurationService,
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
  const existing = ctx.getProfileRow(profileId)
  if (!existing) throw new AgentConfigurationError(404, 'profile_not_found', 'Profile not found')
  ctx.requireExpectedVersion(
    input.expectedVersion,
    existing.version,
    'Profile changed by another request. Refresh and review your changes.',
  )
  const name = input.name !== undefined ? ctx.validateProfileName(input.name) : existing.name
  if (name !== existing.name) ctx.assertUniqueProfileName(name, profileId)
  const description =
    input.description !== undefined
      ? ctx.validateProfileDescription(input.description)
      : existing.description
  const { patch, resets } = ctx.validatePatchInput(input.settings, input.resetFields)
  const proposed = resetPatchFields(
    mergePatches(existing.settings as MonitoringConfigPatch, patch),
    resets,
  )
  const settingsChanged =
    patchFingerprintValue(proposed) !==
    patchFingerprintValue(existing.settings as MonitoringConfigPatch)
  const metadataChanged = name !== existing.name || description !== existing.description
  if (!settingsChanged && !metadataChanged) {
    return {
      profile: ctx.getProfile(profileId),
      results: [],
      summary: { total: 0, changed: 0, unchanged: 0, errors: 0 },
    }
  }
  const now = Date.now()
  if (!settingsChanged) {
    ctx.db
      .update(agentConfigurationProfiles)
      .set({
        name,
        description,
        version: existing.version + 1,
        updatedAt: now,
        updatedBy: actor.id,
      })
      .where(eq(agentConfigurationProfiles.id, profileId))
      .run()
    ctx.bus.emit('agent.configuration.summary.changed', { machineId: null })
    return {
      profile: ctx.getProfile(profileId),
      results: [],
      summary: { total: 0, changed: 0, unchanged: 0, errors: 0 },
    }
  }
  const preview = ctx.previewProfile(profileId, { settings: proposed }, { issue: false })
  ctx.verifyPreviewIssued(
    input.previewFingerprint,
    preview.fingerprint,
    { kind: 'profile', profileId },
    { required: true },
  )
  const global = ctx.getGlobalSettings()
  const machineRows = ctx.db.select().from(machines).all()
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
      .update(agentConfigurationProfiles)
      .set({
        name,
        description,
        settings: proposed,
        version: existing.version + 1,
        updatedAt: now,
        updatedBy: actor.id,
      })
      .where(eq(agentConfigurationProfiles.id, profileId))
      .run()
    for (const machine of machineRows) {
      const row = ctx.rawState(machine.id) ?? ctx.ensureState(machine.id, now)
      if (row.mode !== 'managed' || row.profileId !== profileId) continue
      const layerPlan = ctx.planLayerChange(machine, row, {
        globalSettings: global,
        profileDraft: { profileId, settings: proposed },
      })
      const checked = validateMonitoringConfig(layerPlan.proposedConfig)
      const issues: MonitoringValidationIssue[] = checked.ok ? [] : [...checked.issues]
      if (issues.length > 0) {
        results.push({
          machineId: machine.id,
          machineName: machine.displayName,
          status: 'error',
          code: issues[0]!.code,
          message: issues[0]!.message,
        })
        continue
      }
      if (
        row.desiredDigest === layerPlan.proposedDigest &&
        row.desiredRevision > 0 &&
        row.desiredConfig
      ) {
        results.push({
          machineId: machine.id,
          machineName: machine.displayName,
          status: 'unchanged',
        })
        continue
      }
      const revision = row.desiredRevision + 1
      const supports = supportsManagedConfig(machine)
      ctx.db
        .update(agentConfigurationMachines)
        .set({
          desiredRevision: revision,
          desiredDigest: layerPlan.proposedDigest,
          desiredConfig: layerPlan.proposedConfig,
          deliveryStatus: supports ? 'pending' : 'unsupported',
          retryCount: 0,
          nextRetryAt: null,
          lastFailureCode: null,
          lastFailureRevision: null,
          lastFailureAt: null,
          updatedAt: now,
          updatedBy: actor.id,
        })
        .where(eq(agentConfigurationMachines.machineId, machine.id))
        .run()
      ctx.db
        .insert(agentConfigurationRevisions)
        .values({
          machineId: machine.id,
          revision,
          generation: row.generation,
          mode: 'managed',
          digest: layerPlan.proposedDigest,
          schemaVersion: MONITORING_CONFIG_SCHEMA_VERSION,
          effectiveConfig: layerPlan.proposedConfig,
          previousRevision: row.desiredRevision > 0 ? row.desiredRevision : null,
          previousDigest: row.desiredDigest,
          source: 'profile',
          action: 'profile.update',
          actorType: actor.type ?? 'user',
          actorId: actor.id,
          profileId,
          reason: input.reason?.trim() || null,
          createdAt: now,
        })
        .run()
      changedIds.push(machine.id)
      results.push({
        machineId: machine.id,
        machineName: machine.displayName,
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
    profile: ctx.getProfile(profileId),
    results,
    summary: {
      total: results.length,
      changed: results.filter((item) => item.status === 'changed').length,
      unchanged: results.filter((item) => item.status === 'unchanged').length,
      errors: results.filter((item) => item.status === 'error').length,
    },
  }
}

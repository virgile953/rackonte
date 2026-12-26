import { randomUUID } from 'node:crypto'
import {
  agentConfigurationMachines,
  agentConfigurationProfiles,
  machines,
} from '@monitoring/database'
import type {
  ConfigOrigin,
  MachineConfigurationPreviewDTO,
  MonitoringConfig,
  MonitoringConfigPatch,
  MonitoringValidationIssue,
} from '@monitoring/protocol'
import { eq } from 'drizzle-orm'
import { resolvePlatform } from '../platform.ts'
import { AgentConfigurationError } from './common.ts'
import { getDefaultsRow, type MachineRow, type ProfileRow, type StateRow } from './mappers.ts'
import { resolveMonitoringConfig } from './resolver.ts'
import type { AgentConfigurationService } from './service.ts'

export function requireMachine(ctx: AgentConfigurationService, machineId: string): MachineRow {
  const machine = ctx.db.select().from(machines).where(eq(machines.id, machineId)).get()
  if (!machine) {
    throw new AgentConfigurationError(404, 'machine_not_found', 'Machine not found')
  }
  return machine
}

export function rawState(ctx: AgentConfigurationService, machineId: string): StateRow | undefined {
  return ctx.db
    .select()
    .from(agentConfigurationMachines)
    .where(eq(agentConfigurationMachines.machineId, machineId))
    .get()
}

export function ensureState(
  ctx: AgentConfigurationService,
  machineId: string,
  now = Date.now(),
): StateRow {
  ctx.requireMachine(machineId)
  const existing = ctx.rawState(machineId)
  if (existing) return existing
  ctx.db
    .insert(agentConfigurationMachines)
    .values({
      machineId,
      mode: 'local',
      profileId: null,
      overrides: {},
      version: 1,
      generation: randomUUID(),
      desiredRevision: 0,
      desiredDigest: null,
      desiredConfig: null,
      deliveryStatus: 'local',
      retryCount: 0,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run()
  const created = ctx.rawState(machineId)
  if (!created) throw new AgentConfigurationError(404, 'machine_not_found', 'Machine not found')
  return created
}

export function getGlobalSettings(ctx: AgentConfigurationService): MonitoringConfigPatch {
  return (getDefaultsRow(ctx.db)?.settings ?? {}) as MonitoringConfigPatch
}

export function getProfileRow(
  ctx: AgentConfigurationService,
  profileId: string | null | undefined,
): ProfileRow | undefined {
  if (!profileId) return undefined
  return ctx.db
    .select()
    .from(agentConfigurationProfiles)
    .where(eq(agentConfigurationProfiles.id, profileId))
    .get()
}

export function layerContext(
  ctx: AgentConfigurationService,
  row: StateRow,
  profileSettings?: MonitoringConfigPatch,
) {
  const defaults = getDefaultsRow(ctx.db)
  const profile = ctx.getProfileRow(row.profileId)
  const global = (defaults?.settings ?? {}) as MonitoringConfigPatch
  const profilePatch =
    profileSettings !== undefined
      ? profileSettings
      : ((profile?.settings ?? null) as MonitoringConfigPatch | null)
  const machine = ctx.db.select().from(machines).where(eq(machines.id, row.machineId)).get()
  const platform = resolvePlatform({
    platform: machine?.platform,
    os: machine?.os,
    capabilities: machine?.capabilities,
  })
  return {
    global,
    profilePatch,
    profile: profile ?? null,
    overrides: row.overrides as MonitoringConfigPatch,
    resolved: resolveMonitoringConfig({
      global,
      profile: profilePatch,
      machine: row.overrides as MonitoringConfigPatch,
      platform,
      supportedCollectors: row.reportedSupportedCollectors,
    }),
    globalVersion: defaults?.version ?? 1,
    profileVersion: profile?.version ?? null,
  }
}

export function buildPreviewDto(
  ctx: AgentConfigurationService,
  input: {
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
  },
): MachineConfigurationPreviewDTO {
  const machine = input.machine
  const row = input.row
  return {
    machineId: machine.id,
    machineName: machine.displayName,
    currentOwnership: row.mode as 'local' | 'managed',
    proposedOwnership: input.proposedMode,
    ownershipChange:
      row.mode !== input.proposedMode
        ? { from: row.mode as 'local' | 'managed', to: input.proposedMode }
        : null,
    currentProfileId: row.profileId,
    proposedProfileId: input.proposedProfileId,
    proposedProfileName:
      input.proposedProfileName ??
      (input.proposedProfileId ? (ctx.getProfileRow(input.proposedProfileId)?.name ?? null) : null),
    currentOverrides: row.overrides as MonitoringConfigPatch,
    proposedOverrides: input.proposedOverrides,
    currentConfig: input.currentConfig,
    proposedConfig: input.proposedConfig,
    changes: input.changes,
    changed: input.changed,
    origins: input.origins,
    validationIssues: input.validationIssues,
    warnings: input.warnings,
    ...(input.unsupportedCollectors && input.unsupportedCollectors.length > 0
      ? { unsupportedCollectors: [...input.unsupportedCollectors] }
      : {}),
    supportsManagement: input.supports,
    online: input.online,
    unsupported: !input.supports,
    locallyRestricted: ((row.appliedLimitations ?? []) as unknown[]).length > 0,
    expectedDelivery: input.expectedDelivery,
    expectedRevision: input.expectedRevision,
    generation: input.generation,
    digest: input.digest,
    expectedVersion: input.expectedVersion,
    currentStatus: input.currentStatus as never,
  }
}

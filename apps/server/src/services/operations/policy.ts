import type { machines } from '@monitoring/database'
import type { ActionDefinition } from '@monitoring/provisioning'
import {
  evaluateMachineOperation,
  type PermissionDecision,
  permissionDenied,
} from '../../security/permissions.ts'
import { resolvePlatform } from '../platform.ts'
import { OperationsError } from './errors.ts'

export type MachineRow = typeof machines.$inferSelect

export const ACTIVE_STATUSES = ['queued', 'retrying', 'running'] as const

export type ManagementInput = Partial<{
  enabled: boolean
  host: string | null
  port: number
  username: string | null
  credentialRef: string | null
  network: string | null
}>

export type ManagementUpdate = {
  sshHost: string | null
  sshHostKeyFingerprint?: null
  hostKeyStatus?: string
  passwordlessSudo?: null
  managementCapabilities?: Record<string, never>
  sshLastCheckedAt?: null
  sshLastSuccessAt?: null
  sshPort: number
  sshUsername: string | null
  sshCredentialRef: string | null
  managementNetwork: string | null
  managementEnabled: boolean
  updatedAt: number
}

export function validateManagementInput(input: ManagementInput): void {
  if (
    input.port !== undefined &&
    (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535)
  ) {
    throw new OperationsError('invalid_port', 'SSH port must be between 1 and 65535')
  }
  if (input.host && !/^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/.test(input.host)) {
    throw new OperationsError('invalid_host', 'Invalid SSH host')
  }
  if (input.username && !/^[a-z_][a-z0-9_-]{0,31}$/i.test(input.username)) {
    throw new OperationsError('invalid_username', 'Invalid SSH username')
  }
  if (input.credentialRef && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(input.credentialRef)) {
    throw new OperationsError('invalid_credential', 'Invalid credential reference')
  }
  if (input.network && !['tailscale', 'lan', 'public', 'custom'].includes(input.network)) {
    throw new OperationsError('invalid_network', 'Invalid management network')
  }
}

export function managementUpdate(
  machine: MachineRow,
  input: ManagementInput,
  now: number,
): ManagementUpdate {
  const hostChanged = input.host !== undefined && input.host !== machine.sshHost
  const next: ManagementUpdate = {
    sshHost: input.host === undefined ? machine.sshHost : input.host,
    ...(hostChanged
      ? {
          sshHostKeyFingerprint: null,
          hostKeyStatus: 'unknown',
          passwordlessSudo: null,
          managementCapabilities: {},
          sshLastCheckedAt: null,
          sshLastSuccessAt: null,
        }
      : {}),
    sshPort: input.port ?? machine.sshPort ?? 22,
    sshUsername: input.username === undefined ? machine.sshUsername : input.username,
    sshCredentialRef:
      input.credentialRef === undefined ? machine.sshCredentialRef : input.credentialRef,
    managementNetwork: input.network === undefined ? machine.managementNetwork : input.network,
    managementEnabled: input.enabled ?? machine.managementEnabled,
    updatedAt: now,
  }
  if (next.managementEnabled && (!next.sshHost || !next.sshUsername || !next.sshCredentialRef)) {
    throw new OperationsError(
      'management_incomplete',
      'Host, username and credential reference are required before enabling remote management',
    )
  }
  return next
}

export function parseManagementCapabilities(stdout: string): {
  hostname: string | null
  arch: string | null
  os: string | null
  version: string | null
  systemd: boolean
  sudo: boolean
  agent: string | false
  docker: boolean
  apt: boolean
  tailscale: string | false
} {
  const parsed: Record<string, string> = {}
  for (const line of stdout.split('\n')) {
    const index = line.indexOf('=')
    if (index > 0 && index < 40) parsed[line.slice(0, index).trim()] = line.slice(index + 1).trim()
  }
  return {
    hostname: parsed.hostname ?? null,
    arch: parsed.arch ?? null,
    os: parsed.os ?? null,
    version: parsed.version ?? null,
    systemd: !!parsed.systemd,
    sudo: parsed.sudo === 'available',
    agent: parsed.agent && parsed.agent !== 'absent' ? parsed.agent : false,
    docker: parsed.docker === 'available',
    apt: parsed.apt === 'available',
    tailscale: parsed.tailscale && parsed.tailscale !== 'absent' ? parsed.tailscale : false,
  }
}

export type AvailabilityContext = {
  managementEnabled?: boolean
  provisioningEnabled: boolean
  provisioningHostsAllowed: boolean
  hostKeyApproved: boolean
  authorized: (kind: 'service' | 'backup') => boolean
}

export function operationDecision(
  machine: MachineRow,
  action: ActionDefinition,
  context: AvailabilityContext,
): PermissionDecision {
  const platform = resolvePlatform({
    platform: machine.platform,
    os: machine.os,
    capabilities: machine.capabilities,
  })
  if (action.executor === 'ssh' && platform !== 'linux') {
    return permissionDenied(
      'unsupported_platform',
      'SSH management operations are supported only for Linux machines',
      'configuration',
      422,
    )
  }
  if (action.id === 'agent.refresh_updates' && platform !== 'linux') {
    return permissionDenied(
      'unsupported_platform',
      'System update collection is not supported on Windows machines',
      'configuration',
      422,
    )
  }
  return evaluateMachineOperation({
    machine: { ...machine, platform },
    action,
    context: {
      managementEnabled: context.managementEnabled ?? true,
      provisioningEnabled: context.provisioningEnabled,
      provisioningHostsAllowed: context.provisioningHostsAllowed,
      hostKeyApproved: context.hostKeyApproved,
      authorized: context.authorized,
    },
  })
}

export function actionAvailability(
  machine: MachineRow,
  action: ActionDefinition,
  context: AvailabilityContext,
): string | null {
  const decision = operationDecision(machine, action, context)
  return decision.allowed ? null : decision.message
}

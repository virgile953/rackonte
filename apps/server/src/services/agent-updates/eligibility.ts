import type { AgentUpdateJobState } from '@monitoring/protocol'
import { AGENT_UPDATE_CAPABILITY } from '@monitoring/shared'
import { normalizeMachineArchitecture, resolvePlatform } from '../platform.ts'

export const AGENT_UPDATE_ACTIVE_STATES: readonly AgentUpdateJobState[] = [
  'pending',
  'downloading',
  'verifying',
  'installing',
  'restarting',
  'awaiting_confirmation',
  'rolling_back',
]

export const AGENT_UPDATE_TERMINAL_STATES: readonly AgentUpdateJobState[] = [
  'completed',
  'failed',
  'rolled_back',
]

export const AGENT_UPDATE_ALL_STATES: readonly AgentUpdateJobState[] = [
  ...AGENT_UPDATE_ACTIVE_STATES,
  ...AGENT_UPDATE_TERMINAL_STATES,
]

export function isAgentUpdateTerminal(state: string): boolean {
  return (AGENT_UPDATE_TERMINAL_STATES as readonly string[]).includes(state)
}

export function isAgentUpdateActive(state: string): boolean {
  return (AGENT_UPDATE_ACTIVE_STATES as readonly string[]).includes(state)
}

/**
 * Capability check only: commands and agent_update.v1 must both be present.
 * Missing capabilities never grant permission.
 */
export function hasAgentUpdateCapability(
  capabilities: readonly string[] | null | undefined,
): boolean {
  if (!Array.isArray(capabilities)) return false
  return capabilities.includes('commands') && capabilities.includes(AGENT_UPDATE_CAPABILITY)
}

export function isAgentUpdateCapableMachine(machine: {
  capabilities?: readonly string[] | null
  platform?: string | null
  os?: string | null
  architecture?: string | null
  protocolVersion?: number | null
}): boolean {
  const platform = resolvePlatform({
    platform: machine.platform,
    os: machine.os,
    capabilities: machine.capabilities ?? [],
  })
  if (platform !== 'windows') return false
  if (machine.protocolVersion !== 1) return false
  if (!hasAgentUpdateCapability(machine.capabilities)) return false
  const arch = normalizeMachineArchitecture(machine.architecture, platform)
  return arch === 'x86_64' || arch === 'amd64' || arch === 'x64'
}

export function metadataContainsWindowsRelease(
  raw: string,
  identity: { version: string; checksum: string; sizeBytes: number },
): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return false
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  const root = parsed as Record<string, unknown>
  if (typeof root.signature !== 'string' || root.signature.trim() === '') return false
  if (root.payload && typeof root.payload === 'object' && !Array.isArray(root.payload)) {
    const releases = (root.payload as { releases?: unknown }).releases
    if (!Array.isArray(releases)) return false
    return releases.some((candidate) => {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false
      const entry = candidate as Record<string, unknown>
      if (entry.component !== 'agent') return false
      if (entry.version !== identity.version) return false
      if (entry.revokedAt !== undefined && entry.revokedAt !== null) return false
      if (!Array.isArray(entry.artifacts)) return false
      return entry.artifacts.some((artifact) => {
        if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact)) return false
        const item = artifact as Record<string, unknown>
        return (
          item.platform === 'windows' &&
          item.architecture === 'amd64' &&
          item.checksum === identity.checksum &&
          item.sizeBytes === identity.sizeBytes
        )
      })
    })
  }
  if (!Array.isArray(root.releases)) return false
  return root.releases.some((candidate) => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false
    const entry = candidate as Record<string, unknown>
    const platform =
      entry.platform === undefined || entry.platform === null || entry.platform === ''
        ? 'linux'
        : entry.platform
    return (
      platform === 'windows' &&
      entry.arch === 'amd64' &&
      entry.version === identity.version &&
      entry.checksum === identity.checksum &&
      entry.sizeBytes === identity.sizeBytes
    )
  })
}

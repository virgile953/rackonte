import type { AppConfig } from '../../config.ts'
import { isValidCredentialRef, isValidHost } from '../../modules/provisioning/validation.ts'
import {
  evaluateManagementEnabled,
  evaluateProvisioningEnabled,
} from '../../security/permissions.ts'
import { assertExternalExecutionAllowed } from '../execution.ts'
import { ProvisioningError } from './errors.ts'

export interface ProvisioningTarget {
  displayName: string
  host: string
  port: number
  username: string
  credentialRef: string
  hostKeyFingerprint: string
  provider?: string | null
  category?: string
  availabilityPolicy?: string
  tags?: string[]
  notes?: string | null
  machineId?: string
}

export function assertProvisioningEnabled(config: AppConfig): void {
  const decision = evaluateProvisioningEnabled(config)
  if (!decision.allowed) {
    throw new ProvisioningError('provisioning_disabled', decision.message, 403)
  }
  assertExternalExecutionAllowed(config, 'provisioning')
}

export function assertManagementEnabled(config: AppConfig): void {
  const decision = evaluateManagementEnabled(config)
  if (!decision.allowed) {
    throw new ProvisioningError('management_disabled', decision.message, 403)
  }
  assertExternalExecutionAllowed(config, 'provisioning')
}

export function isAllowedHost(
  config: AppConfig,
  host: string,
  discoveredHost?: (host: string) => boolean,
): boolean {
  const normalized = host.trim().toLowerCase()
  if (!normalized) return false
  if (discoveredHost?.(normalized)) return true
  const allowed = config.provisioningAllowedHosts
  if (allowed.length === 0) return false
  return allowed.some((entry) => {
    const candidate = entry.trim().toLowerCase()
    if (!candidate) return false
    if (candidate.startsWith('*.')) return normalized.endsWith(candidate.slice(1))
    return normalized === candidate
  })
}

export function validateProvisioningTarget(
  config: AppConfig,
  target: ProvisioningTarget,
  keyAvailable?: (name: string) => boolean,
  discoveredHost?: (host: string) => boolean,
): void {
  assertProvisioningEnabled(config)
  if (!isValidHost(target.host)) throw new ProvisioningError('invalid_host', 'Invalid SSH host')
  if (!isAllowedHost(config, target.host, discoveredHost)) {
    throw new ProvisioningError(
      'host_not_allowed',
      'SSH host is not in PROVISIONING_ALLOWED_HOSTS',
      403,
    )
  }
  if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535) {
    throw new ProvisioningError('invalid_port', 'Invalid SSH port')
  }
  if (!/^[a-z_][a-z0-9_-]{0,31}$/i.test(target.username)) {
    throw new ProvisioningError('invalid_username', 'Invalid SSH username')
  }
  if (!isValidCredentialRef(target.credentialRef) || target.credentialRef.endsWith('.pub')) {
    throw new ProvisioningError('invalid_credential', 'Invalid SSH credential reference')
  }
  if (!/^SHA256:[A-Za-z0-9+/]{43}=?$/.test(target.hostKeyFingerprint)) {
    throw new ProvisioningError('invalid_fingerprint', 'Invalid SSH host key fingerprint')
  }
  if (keyAvailable && !keyAvailable(target.credentialRef)) {
    throw new ProvisioningError(
      'credential_missing',
      'The referenced SSH key is not present in the provisioning key directory',
      422,
    )
  }
}
